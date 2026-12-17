import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip04,
  nip17,
  nip19,
  nip57,
  verifyEvent,
  type Event,
  type Filter,
} from "nostr-tools";
import { loadConfig, normalizePubkey, parseSecretKey } from "../src/config.ts";
import { AgentRouter, sanitizeReplyForNostr } from "../src/llm/index.ts";
import { buildAgentProcessEnv } from "../src/llm/process-env.ts";
import { DatabaseInstanceLock } from "../src/instance-lock.ts";
import {
  OpencodeProvider,
  buildOpencodeIsolatedConfig,
  parseOpencodeJsonOutput,
} from "../src/llm/opencode.ts";
import type { AgentProvider } from "../src/llm/types.ts";
import {
  buildSignedReply,
  evaluateMention,
  extractInlineMentionedPubkeys,
  extractQuotedEventPointers,
} from "../src/nostr/mention.ts";
import {
  ThreadResolver,
  buildNip17RelayListEvent,
  parseNip65InboxRelays,
  parseNip65RelaySet,
  parseNip17RelayList,
  resolveBotRelaySet,
} from "../src/nostr/thread.ts";
import { AskNostrBot, selectRunnableWorkItemIndex } from "../src/nostr/bot.ts";
import { buildPrivateMessagePrompt, buildThreadContextPrompt } from "../src/prompt.ts";
import { BotStore, createStartupBackup } from "../src/store.ts";
import {
  BOT_COMMANDS,
  formatCommandHelp,
  formatModels,
  formatUserStats,
  formatUnknownCommand,
  parsePrivateBotCommand,
  parsePublicBotCommand,
} from "../src/nostr/commands.ts";
import {
  discoverZapReceiptPubkey,
  formatZapTransparency,
  validateZapReceipt,
} from "../src/nostr/zaps.ts";

describe("command parsing and user-scoped stats", () => {
  const bot = makeKeypair();
  const alice = makeKeypair();
  const bob = makeKeypair();

  test("recognizes public commands only after an explicit bot mention", () => {
    expect(parsePublicBotCommand(`nostr:${bot.npub} /status`, bot.pk)).toEqual({
      kind: "status",
    });
    expect(parsePublicBotCommand(`nostr:${bot.npub} /help`, bot.pk)).toEqual({
      kind: "help",
    });
    expect(parsePublicBotCommand(`nostr:${bot.npub} /transparency`, bot.pk)).toEqual({
      kind: "transparency",
    });
    expect(parsePublicBotCommand("@asknostr /status", bot.pk, ["asknostr"])).toEqual({
      kind: "status",
    });
    expect(parsePublicBotCommand("/status", bot.pk)).toBeUndefined();
    expect(parsePublicBotCommand(`nostr:${bot.npub} hello /status`, bot.pk)).toBeUndefined();
    expect(parsePrivateBotCommand("/STATUS")).toEqual({ kind: "status" });
    expect(parsePrivateBotCommand("/help")).toEqual({ kind: "help" });
    expect(parsePrivateBotCommand("/transparency")).toEqual({ kind: "transparency" });
    expect(parsePrivateBotCommand("/balance")).toEqual({ kind: "unknown", name: "balance" });
    expect(parsePrivateBotCommand("/models")).toEqual({ kind: "models" });
    expect(parsePrivateBotCommand("/config/model 2")).toEqual({ kind: "config_model", index: 2 });
  });

  test("builds help dynamically from the implemented command catalog", () => {
    const models = [{
      provider: "opencode" as const,
      model: "opencode/big-pickle",
      label: "opencode/big-pickle",
      priceSats: 12,
    }];
    const help = formatCommandHelp(true, models);
    for (const command of BOT_COMMANDS) {
      expect(help).toContain(`/${command.name}`);
      expect(help).toContain(command.description);
    }
    expect(BOT_COMMANDS.map((command) => command.name)).toEqual([
      "help",
      "status",
      "transparency",
      "models",
      "config",
      "config/model N",
    ]);
    expect(formatCommandHelp(true, models)).toContain("/transparency");
    expect(help).toContain("Each AI answer costs 12 sats. Commands are free.");
    expect(help.startsWith("Each AI answer costs 12 sats. Commands are free.\n\nAvailable commands:")).toBe(
      true,
    );
    expect(formatCommandHelp(true, [{ ...models[0]!, priceSats: 37 }])).toContain(
      "Each AI answer costs 37 sats. Commands are free.",
    );
    expect(formatCommandHelp(true, [models[0]!, { ...models[0]!, model: "opencode/other", priceSats: 100 }])).toContain(
      "AI answers cost 12 to 100 sats depending on the selected model. Commands are free.",
    );
    const freeHelp = formatCommandHelp(true, [{ ...models[0]!, priceSats: 0 }]);
    expect(freeHelp).toContain("AI answers are currently free. Commands are free.");
    expect(
      freeHelp.startsWith("AI answers are currently free. Commands are free.\n\nAvailable commands:"),
    ).toBe(true);
    expect(help).toContain("Available commands:");
    expect(help).not.toContain("Public:");
    expect(help).not.toContain("Private:");
    expect(help).not.toContain("Muestra");
    expect(help.split("\n")).toHaveLength(BOT_COMMANDS.length + 3);
    const publicHelp = formatCommandHelp(false, models);
    expect(publicHelp).not.toContain("/models");
    expect(publicHelp).toContain("Each AI answer costs 12 sats. Commands are free.");
    expect(publicHelp.startsWith("Each AI answer costs 12 sats. Commands are free.\n\n")).toBe(
      true,
    );
    expect(publicHelp.split("\n")).toHaveLength(6);
  });

  test("shows formatted help after an unknown command, filtered for the conversation", () => {
    const models = [{
      provider: "opencode" as const,
      model: "opencode/big-pickle",
      label: "opencode/big-pickle",
      priceSats: 12,
    }];
    expect(formatUnknownCommand("stats", true, models)).toBe(
      `Unknown command /stats.\n${formatCommandHelp(true, models)}`,
    );
    const publicResponse = formatUnknownCommand("bogus", false, models);
    expect(publicResponse).toBe(`Unknown command /bogus.\n${formatCommandHelp(false, models)}`);
    expect(publicResponse).toContain(
      "Unknown command /bogus.\nEach AI answer costs 12 sats. Commands are free.\n\nAvailable commands:",
    );
    expect(publicResponse).toContain("/status — Shows your request totals and balance or free-account status.");
    expect(publicResponse).not.toContain("/models");
  });

  test("lists each model with its configured sat price and current marker", () => {
    const models = [
      {
        provider: "opencode" as const,
        model: "opencode/deepseek-v4.1-flash-free",
        label: "opencode/deepseek-v4.1-flash-free",
        priceSats: 0,
      },
      {
        provider: "opencode" as const,
        model: "opencode/big-pickle",
        label: "opencode/big-pickle",
        priceSats: 100,
      },
    ];
    expect(formatModels(models, models[0])).toBe(
      [
        "Available models:",
        "1. opencode/deepseek-v4.1-flash-free — 0 sats — current",
        "2. opencode/big-pickle — 100 sats",
        "Change your selection in a DM with /config/model N.",
      ].join("\n"),
    );
  });

  test("formats Zap totals as NIP-57 receipts, not wallet balance", () => {
    const formatted = formatZapTransparency(
      { receiptCount: 2, totalMsats: 21_500, latestReceiptAt: 1_700_000_000 },
      "a".repeat(64),
    );
    expect(formatted).toContain("21.5 sats");
    expect(formatted).toContain("2");
    expect(formatted).toContain("not wallet balance");
    expect(
      formatZapTransparency(
        { receiptCount: 0, totalMsats: 0, latestReceiptAt: null },
        null,
      ),
    ).toContain("does not mean that 0 sats were received");
  });

  test("discovers the trusted NIP-57 signer from the bot's signed profile and LNURL metadata", async () => {
    const profile = finalizeEvent(
      {
        kind: 0,
        created_at: 1_700_000_000,
        tags: [],
        content: JSON.stringify({ lud16: "asknostr@example.org" }),
      },
      bot.sk,
    );
    const trustedProvider = "b".repeat(64);
    const fetcher = async (input: string | URL) => {
      expect(String(input)).toBe("https://example.org/.well-known/lnurlp/asknostr");
      return Response.json({ allowsNostr: true, nostrPubkey: trustedProvider });
    };
    expect(await discoverZapReceiptPubkey(profile, bot.pk, fetcher)).toBe(trustedProvider);
    expect(await discoverZapReceiptPubkey(profile, alice.pk, fetcher)).toBeNull();

    const untrustedProfile = finalizeEvent(
      {
        kind: 0,
        created_at: 1_700_000_001,
        tags: [],
        content: JSON.stringify({ lud16: "attacker@127.0.0.1" }),
      },
      bot.sk,
    );
    expect(await discoverZapReceiptPubkey(untrustedProfile, bot.pk, fetcher)).toBeNull();
  });

  test("validates NIP-57 Zap receipts against provider, recipient, request signature and invoice amount", () => {
    const provider = makeKeypair();
    const payer = makeKeypair();
    const request = finalizeEvent(
      {
        kind: 9734,
        created_at: 1_700_000_010,
        content: "",
        tags: [
          ["p", bot.pk],
          ["amount", "21000"],
          ["relays", "wss://relay.example"],
        ],
      },
      payer.sk,
    );
    const bolt11 = `lnbc210n1${"a".repeat(70)}`;
    const receipt = finalizeEvent(
      {
        kind: 9735,
        created_at: 1_700_000_020,
        content: "",
        tags: [
          ["p", bot.pk],
          ["P", payer.pk],
          ["bolt11", bolt11],
          ["description", JSON.stringify(request)],
        ],
      },
      provider.sk,
    );
    expect(validateZapReceipt(receipt, bot.pk, provider.pk)).toEqual({
      eventId: receipt.id,
      recipientPubkey: bot.pk,
      senderPubkey: payer.pk,
      receiptPubkey: provider.pk,
      amountMsats: 21_000,
      createdAt: receipt.created_at,
    });
    expect(validateZapReceipt(receipt, alice.pk, provider.pk)).toBeNull();
    expect(validateZapReceipt(receipt, bot.pk, alice.pk)).toBeNull();

    const wrongAmountRequest = finalizeEvent(
      {
        kind: 9734,
        created_at: 1_700_000_010,
        content: "",
        tags: [
          ["p", bot.pk],
          ["amount", "22000"],
          ["relays", "wss://relay.example"],
        ],
      },
      payer.sk,
    );
    const wrongAmountReceipt = finalizeEvent(
      {
        kind: 9735,
        created_at: 1_700_000_020,
        content: "",
        tags: [
          ["p", bot.pk],
          ["P", payer.pk],
          ["bolt11", bolt11],
          ["description", JSON.stringify(wrongAmountRequest)],
        ],
      },
      provider.sk,
    );
    expect(validateZapReceipt(wrongAmountReceipt, bot.pk, provider.pk)).toBeNull();
    expect(nip57.getSatoshisAmountFromBolt11(bolt11)).toBe(21);
  });

  test("wraps NIP-17 commands to recipient and sender archive", () => {
    const wraps = nip17.wrapManyEvents(
      alice.sk,
      [{ publicKey: bot.pk, relayUrl: "wss://private.example" }],
      "/status",
    );
    expect(wraps).toHaveLength(2);

    const botWrap = wraps.find((wrap) =>
      wrap.tags.some((tag) => tag[0] === "p" && tag[1] === bot.pk),
    );
    expect(botWrap).toBeDefined();
    const rumor = nip17.unwrapEvent(botWrap!, bot.sk);
    expect(rumor.kind).toBe(14);
    expect(rumor.pubkey).toBe(alice.pk);
    expect(rumor.content).toBe("/status");
  });

  test("encrypts and decrypts a legacy NIP-04 command for compatibility", () => {
    const encrypted = nip04.encrypt(alice.sk, bot.pk, "/status");
    expect(nip04.decrypt(bot.sk, alice.pk, encrypted)).toBe("/status");
  });

  test("reports request totals only for the requesting pubkey", () => {
    const store = new BotStore(":memory:");
    try {
      store.tryClaimEvent("a1", alice.pk, "a1", 100);
      store.markReplied("a1", "reply-a1", { nowSec: 101 });
      store.tryClaimEvent("a2", alice.pk, "a2", 102);
      store.markSkipped("a2", "rate_limited");
      store.tryClaimEvent("b1", bob.pk, "b1", 103);
      store.markFailed("b1", "failed");

      expect(store.getUserRequestStats(alice.pk)).toEqual({
        replied: 1,
        skipped: 1,
        failed: 0,
      });
      expect(store.getUserRequestStats(bob.pk)).toEqual({
        replied: 0,
        skipped: 0,
        failed: 1,
      });
      const formatted = formatUserStats(store.getUserRequestStats(alice.pk), "42 sats");
      expect(formatted).toBe(
        "Balance: 42 sats\n\nYour asknostr stats:\n• Answered: 1\n• Skipped: 1\n• Failed: 0",
      );
      expect(formatUserStats(store.getUserRequestStats(alice.pk), "Free account")).toContain(
        "Balance: Free account\n\nYour asknostr stats:",
      );
    } finally {
      store.close();
    }
  });

  test("parses NIP-17 relay lists, not NIP-65 relay tags", () => {
    const event = finalizeEvent(
      {
        kind: 10050,
        created_at: 1_700_000_000,
        tags: [
          ["relay", "wss://inbox.example"],
          ["r", "wss://not-inbox.example", "read"],
        ],
        content: "",
      },
      bot.sk,
    );
    expect(parseNip17RelayList(event)).toEqual(["wss://inbox.example"]);
    expect(parseNip17RelayList({ ...event, kind: 10002 })).toEqual([]);
  });

  test("builds a signed NIP-17 inbox list from configured relays", () => {
    const relayList = buildNip17RelayListEvent(bot.sk, [
      "wss://one.example/",
      "wss://two.example",
      "wss://three.example",
      "wss://four.example",
    ]);
    expect(relayList.kind).toBe(10050);
    expect(relayList.pubkey).toBe(bot.pk);
    expect(verifyEvent(relayList)).toBe(true);
    expect(parseNip17RelayList(relayList)).toEqual([
      "wss://one.example",
      "wss://two.example",
      "wss://three.example",
    ]);
  });
});

describe("model-aware request scheduling", () => {
  test("caps local-model requests while allowing hosted requests to bypass a full local queue", () => {
    expect(selectRunnableWorkItemIndex([true, true, false], 3, 3)).toBe(2);
    expect(selectRunnableWorkItemIndex([true, false], 2, 3)).toBe(0);
    expect(selectRunnableWorkItemIndex([true, true], 3, 3)).toBe(-1);
    expect(selectRunnableWorkItemIndex([false, false], 3, 3)).toBe(0);
  });
});

function makeKeypair() {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  return {
    sk,
    pk,
    nsec: nip19.nsecEncode(sk),
    npub: nip19.npubEncode(pk),
  };
}

describe("env configuration & key parsing", () => {
  test("uses one configured data directory for the SQLite database", () => {
    const cfg = loadConfig(
      { ASKNOSTR_DATA_DIR: "./test-data", DB_PATH: "./legacy/custom.sqlite" },
      { requireNostrKey: false },
    );
    expect(resolve(cfg.dbPath)).toBe(resolve("./test-data/asknostr.db"));
  });

  test("never passes the Nostr signing key into an agent child process", () => {
    const childEnv = buildAgentProcessEnv({
      NOSTR_SECRET_KEY: "must-not-leak",
      OPENCODE_API_KEY: "provider-auth",
      PATH: "/usr/bin",
    });
    expect(childEnv.NOSTR_SECRET_KEY).toBeUndefined();
    expect(childEnv.OPENCODE_API_KEY).toBe("provider-auth");
    expect(childEnv.PATH).toBe("/usr/bin");
  });

  test("configures Nostr identity, agent provider, model, and prompt via env vars", () => {
    const bot = makeKeypair();
    expect(getPublicKey(parseSecretKey(bot.nsec))).toBe(bot.pk);

    const cfg = loadConfig({
      NOSTR_SECRET_KEY: bot.nsec,
      AGENT_PROVIDER: "opencode",
      AGENT_AVAILABLE_MODELS: "opencode/big-pickle:0",
      AGENT_FALLBACK_PROVIDER: "ollama",
      AGENT_FALLBACK_MODEL: "qwen3.5:4b",
      AGENT_SYSTEM_PROMPT: "test runtime prompt",
      OPENCODE_INSTRUCTIONS: "/root/.agents/skills/caveman/SKILL.md",
      BOT_ALIASES: "@asknostr",
    });

    expect(cfg.nostr.pubkey).toBe(bot.pk);
    expect(cfg.nostr.npub).toBe(bot.npub);
    expect(cfg.nostr.aliases).toEqual(["asknostr"]);
    expect("profile" in cfg.nostr).toBe(false);
    expect(cfg.agent.provider).toBe("opencode");
    expect(cfg.agent.model).toBe("opencode/big-pickle");
    expect(cfg.agent.availableModels).toEqual([
      {
        provider: "opencode",
        model: "opencode/big-pickle",
        label: "opencode/big-pickle",
        priceSats: 0,
      },
    ]);
    expect(cfg.agent.fallbackProvider).toBe("ollama");
    expect(cfg.agent.fallbackModel).toBe("qwen3.5:4b");
    expect(cfg.agent.opencode.instructions).toEqual([
      "/root/.agents/skills/caveman/SKILL.md",
    ]);
    expect(cfg.agent.systemPromptSource).toBe("env:AGENT_SYSTEM_PROMPT");
    expect(cfg.billing.freeAccessPubkeys.size).toBe(0);
  });

  test("supports codex and openai providers via AGENT_PROVIDER", () => {
    const cfgCodex = loadConfig(
      { AGENT_PROVIDER: "codex", AGENT_AVAILABLE_MODELS: "o4-mini:0" },
      { requireNostrKey: false },
    );
    expect(cfgCodex.agent.provider).toBe("codex");
    expect(cfgCodex.agent.model).toBe("o4-mini");

    const cfgOpenAi = loadConfig(
      {
        AGENT_PROVIDER: "openai",
        AGENT_AVAILABLE_MODELS: "grok-3-mini:100",
        OPENAI_BASE_URL: "https://api.x.ai/v1",
      },
      { requireNostrKey: false },
    );
    expect(cfgOpenAi.agent.provider).toBe("openai");
    expect(cfgOpenAi.agent.model).toBe("grok-3-mini");
    expect(cfgOpenAi.agent.availableModels[0]?.priceSats).toBe(100);
    expect(cfgOpenAi.agent.openai.baseUrl).toBe("https://api.x.ai/v1");
  });

  test("requires model:priceSats entries with non-negative whole-sat prices", () => {
    expect(() => loadConfig({ AGENT_AVAILABLE_MODELS: "gpt-test" }, { requireNostrKey: false })).toThrow(
      '"model:priceSats"',
    );
    expect(() => loadConfig({ AGENT_AVAILABLE_MODELS: "gpt-test:-1" }, { requireNostrKey: false })).toThrow(
      "non-negative whole number of sats",
    );
    expect(() => loadConfig({ AGENT_AVAILABLE_MODELS: "gpt-test:1.5" }, { requireNostrKey: false })).toThrow(
      "non-negative whole number of sats",
    );
  });

  test("uses one comma-separated model list with per-model prices and the first model as default", () => {
    const cfg = loadConfig({
      AGENT_PROVIDER: "openai",
      AGENT_AVAILABLE_MODELS: "gpt-test:0, gpt-other:100",
    }, { requireNostrKey: false });
    expect(cfg.agent.model).toBe("gpt-test");
    expect(cfg.agent.availableModels).toEqual([
      { provider: "openai", model: "gpt-test", label: "gpt-test", priceSats: 0 },
      { provider: "openai", model: "gpt-other", label: "gpt-other", priceSats: 100 },
    ]);
    expect(loadConfig({}, { requireNostrKey: false }).agent.availableModels).toEqual([
      {
        provider: "opencode",
        model: "opencode/big-pickle",
        label: "opencode/big-pickle",
        priceSats: 0,
      },
    ]);
    expect(() => loadConfig({
      AGENT_AVAILABLE_MODELS: "gpt-test:0,gpt-test:100",
    }, { requireNostrKey: false })).toThrow("duplicate model");

    const cfgOllamaViaOpencode = loadConfig({
      AGENT_PROVIDER: "opencode",
      AGENT_AVAILABLE_MODELS: "ollama/qwen3.5:4b:0",
    }, { requireNostrKey: false });
    expect(cfgOllamaViaOpencode.agent.provider).toBe("opencode");
    expect(cfgOllamaViaOpencode.agent.model).toBe("ollama/qwen3.5:4b");
    expect(cfgOllamaViaOpencode.agent.availableModels).toEqual([
      {
        provider: "opencode",
        model: "ollama/qwen3.5:4b",
        label: "ollama/qwen3.5:4b",
        priceSats: 0,
      },
    ]);

    const cfgWithLabel = loadConfig({
      AGENT_PROVIDER: "opencode",
      AGENT_AVAILABLE_MODELS: "ollama/cloudroom:2bit:0",
      AGENT_MODEL_LABELS: "ollama/cloudroom:2bit=davidondrej/Qwen4-35B-A3B-Cloudroom-GGUF (2bit)",
    }, { requireNostrKey: false });
    expect(cfgWithLabel.agent.availableModels).toEqual([
      {
        provider: "opencode",
        model: "ollama/cloudroom:2bit",
        label: "davidondrej/Qwen4-35B-A3B-Cloudroom-GGUF (2bit)",
        priceSats: 0,
      },
    ]);
  });

  test("normalizes npub, nprofile, and hex pubkeys", () => {
    const user = makeKeypair();
    const nprofile = nip19.nprofileEncode({ pubkey: user.pk, relays: ["wss://nos.lol"] });
    expect(normalizePubkey(user.npub)).toBe(user.pk);
    expect(normalizePubkey(nprofile)).toBe(user.pk);
    expect(normalizePubkey(user.pk.toUpperCase())).toBe(user.pk);
  });

  test("loads comma-separated free-access pubkeys in canonical hex form", () => {
    const user = makeKeypair();
    const cfg = loadConfig(
      { FREE_ACCESS_PUBKEYS: ` ${user.npub}, ${user.pk.toUpperCase()} ` },
      { requireNostrKey: false },
    );
    expect(cfg.billing.freeAccessPubkeys).toEqual(new Set([user.pk]));
    expect(loadConfig({}, { requireNostrKey: false }).billing.freeAccessPubkeys.size).toBe(0);
  });
});

describe("AI message chat and failure notices", () => {
  function createBot(overrides: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "asknostr-dm-test-"));
    const botKeys = makeKeypair();
    const user = makeKeypair();
    const config = loadConfig({
      NOSTR_SECRET_KEY: botKeys.nsec,
      ASKNOSTR_DATA_DIR: dir,
      AGENT_PROVIDER: "openai",
      AGENT_AVAILABLE_MODELS: "test-free:0,test-paid:100",
      RATE_LIMIT_PER_MINUTE: "20",
      ...overrides,
    });
    const bot = new AskNostrBot(config);
    const store = (bot as any).store as BotStore;
    const agentCalls: Array<{
      prompt: string;
      override?: { provider: string; model: string };
    }> = [];
    const sent: Array<{
      recipient: string;
      content: string;
      replyToEventId?: string;
      protocol?: string;
    }> = [];
    const published: Event[] = [];
    let deliverReply = true;
    let agentError: Error | undefined;

    (bot as any).agent.answer = async (
      prompt: string,
      override?: { provider: string; model: string },
    ) => {
      agentCalls.push({ prompt, override });
      if (agentError) throw agentError;
      return {
        text: "Private answer",
        provider: "openai",
        model: override?.model ?? "test-free",
        latencyMs: 12,
      };
    };
    (bot as any).pool.publish = (_relays: string[], event: Event) => {
      published.push(event);
      return [Promise.resolve("ok")];
    };
    (bot as any).sendPrivateMessage = async (
      recipient: string,
      content: string,
      replyToEventId?: string,
      protocol?: string,
    ) => {
      sent.push({ recipient, content, replyToEventId, protocol });
      return deliverReply ? { recipientEventId: `reply-${sent.length}` } : undefined;
    };

    async function sendDm(content: string, createdAt = 1_700_000_000) {
      const event = finalizeEvent(
        {
          kind: 4,
          created_at: createdAt,
          tags: [["p", botKeys.pk]],
          content: nip04.encrypt(user.sk, botKeys.pk, content),
        },
        user.sk,
      );
      await (bot as any).handlePrivateMessage({
        channel: "private",
        event,
        senderPubkey: user.pk,
        content,
        replyToEventId: event.id,
        createdAt: event.created_at,
        protocol: "nip04",
      });
      return event;
    }

    function requestRow(eventId: string) {
      return (store as any).db
        .query(
          "SELECT status, provider, model, cost_sats, reply_event_id, reason FROM requests WHERE event_id = ?",
        )
        .get(eventId);
    }

    function ledgerRows() {
      return (store as any).db
        .query("SELECT delta_sats, kind, ref_event_id FROM credit_ledger ORDER BY id")
        .all();
    }

    return {
      bot,
      botKeys,
      user,
      store,
      agentCalls,
      sent,
      published,
      sendDm,
      requestRow,
      ledgerRows,
      setReplyDelivery(value: boolean) {
        deliverReply = value;
      },
      setAgentError(value: Error | undefined) {
        agentError = value;
      },
      async cleanup() {
        await bot.stop();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  test("answers a direct message without a command using the free model", async () => {
    const ctx = createBot();
    try {
      const event = await ctx.sendDm("  Hello privately  ");
      expect(ctx.agentCalls).toHaveLength(1);
      expect(ctx.agentCalls[0]!.override).toBeUndefined();
      expect(ctx.agentCalls[0]!.prompt).toContain('channel="private"');
      expect(ctx.agentCalls[0]!.prompt).toContain("Hello privately");
      expect(ctx.agentCalls[0]!.prompt).not.toContain("  Hello privately  ");
      expect(ctx.agentCalls[0]!.prompt).toContain("2023-11-14T22:13:20.000Z");
      expect(ctx.sent).toHaveLength(1);
      expect(ctx.sent[0]).toMatchObject({
        recipient: ctx.user.pk,
        content: "Private answer",
        replyToEventId: event.id,
        protocol: "nip04",
      });
      expect(ctx.requestRow(event.id)).toMatchObject({
        status: "replied",
        provider: "openai",
        model: "test-free",
        cost_sats: 0,
        reply_event_id: "reply-1",
      });
      expect(ctx.store.getUserBalanceSats(ctx.user.pk)).toBe(0);
      expect(ctx.ledgerRows()).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("charges the selected paid model for a direct message", async () => {
    const ctx = createBot();
    try {
      ctx.store.setUserModel(ctx.user.pk, "openai", "test-paid");
      expect(
        ctx.store.creditZapTopup({
          pubkey: ctx.user.pk,
          sats: 150,
          zapReceiptId: "zap-dm-paid",
        }),
      ).toBe(true);
      const event = await ctx.sendDm("Answer this paid question");
      expect(ctx.agentCalls).toHaveLength(1);
      expect(ctx.agentCalls[0]!.override).toEqual({ provider: "openai", model: "test-paid" });
      expect(ctx.sent[0]?.content).toBe("Private answer");
      expect(ctx.requestRow(event.id)).toMatchObject({
        status: "replied",
        provider: "openai",
        model: "test-paid",
        cost_sats: 100,
      });
      expect(ctx.store.getUserBalanceSats(ctx.user.pk)).toBe(50);
      expect(ctx.ledgerRows()).toEqual([
        { delta_sats: 150, kind: "zap_topup", ref_event_id: "zap-dm-paid" },
        { delta_sats: -100, kind: "query_charge", ref_event_id: `charge:${event.id}` },
      ]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("does not invoke a paid model without enough credits", async () => {
    const ctx = createBot();
    try {
      ctx.store.setUserModel(ctx.user.pk, "openai", "test-paid");
      const event = await ctx.sendDm("Can I ask with no balance?");
      expect(ctx.agentCalls).toHaveLength(0);
      expect(ctx.sent).toHaveLength(1);
      expect(ctx.sent[0]?.content).toBe(
        "Insufficient credits. Price for this model: 100 sats. Check /status.",
      );
      expect(ctx.requestRow(event.id)).toMatchObject({
        status: "replied",
        provider: null,
        model: null,
        cost_sats: 0,
      });
      expect(ctx.store.getUserBalanceSats(ctx.user.pk)).toBe(0);
      expect(ctx.ledgerRows()).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("refunds a paid direct message when no private reply can be published", async () => {
    const ctx = createBot();
    try {
      ctx.store.setUserModel(ctx.user.pk, "openai", "test-paid");
      ctx.store.creditZapTopup({
        pubkey: ctx.user.pk,
        sats: 100,
        zapReceiptId: "zap-dm-refund",
      });
      ctx.setReplyDelivery(false);
      const event = await ctx.sendDm("This reply will fail");
      expect(ctx.agentCalls).toHaveLength(1);
      expect(ctx.requestRow(event.id)).toMatchObject({
        status: "failed",
        reason: "No compatible private-message relays available for nip04 response",
      });
      expect(ctx.store.getUserBalanceSats(ctx.user.pk)).toBe(100);
      expect(ctx.ledgerRows()).toEqual([
        { delta_sats: 100, kind: "zap_topup", ref_event_id: "zap-dm-refund" },
        { delta_sats: -100, kind: "query_charge", ref_event_id: `charge:${event.id}` },
        { delta_sats: 100, kind: "admin_adjust", ref_event_id: `refund:${event.id}` },
      ]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("sends a generic failure notice and refunds when private inference fails", async () => {
    const ctx = createBot();
    try {
      ctx.store.setUserModel(ctx.user.pk, "openai", "test-paid");
      ctx.store.creditZapTopup({
        pubkey: ctx.user.pk,
        sats: 150,
        zapReceiptId: "zap-dm-error",
      });
      ctx.setAgentError(new Error("provider.free-limit HTTP 429 secret-internal-detail"));
      const event = await ctx.sendDm("This inference will fail");
      expect(ctx.agentCalls).toHaveLength(1);
      expect(ctx.sent).toHaveLength(1);
      expect(ctx.sent[0]).toMatchObject({
        recipient: ctx.user.pk,
        content: "I couldn't process this request right now. Please try again later.",
        replyToEventId: event.id,
        protocol: "nip04",
      });
      expect(ctx.sent[0]?.content).not.toContain("429");
      expect(ctx.requestRow(event.id)).toMatchObject({
        status: "failed",
        cost_sats: 0,
        provider: null,
        model: null,
      });
      expect(ctx.requestRow(event.id).reason).toContain("provider.free-limit");
      expect(ctx.store.getUserBalanceSats(ctx.user.pk)).toBe(150);
      expect(ctx.ledgerRows()).toEqual([
        { delta_sats: 150, kind: "zap_topup", ref_event_id: "zap-dm-error" },
        { delta_sats: -100, kind: "query_charge", ref_event_id: `charge:${event.id}` },
        { delta_sats: 100, kind: "admin_adjust", ref_event_id: `refund:${event.id}` },
      ]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("sends a generic failure reply for a public mention when inference fails", async () => {
    const ctx = createBot();
    try {
      ctx.setAgentError(new Error("provider.free-limit HTTP 429 secret-internal-detail"));
      (ctx.bot as any).threads.reconstruct = async (event: Event) => ({
        rootEvent: undefined,
        parentEvent: undefined,
        ancestors: [],
        quotedEvents: [],
        triggerEvent: event,
        profiles: new Map(),
      });
      (ctx.bot as any).threads.fetchUserInboxRelays = async () => [];
      const event = finalizeEvent(
        {
          kind: 1,
          created_at: 1_700_000_100,
          tags: [["p", ctx.botKeys.pk]],
          content: `nostr:${ctx.botKeys.npub} Please answer this`,
        },
        ctx.user.sk,
      );
      await ctx.bot.handleEvent(event);
      expect(ctx.agentCalls).toHaveLength(1);
      expect(ctx.published).toHaveLength(1);
      const reply = ctx.published[0]!;
      expect(reply.pubkey).toBe(ctx.botKeys.pk);
      expect(reply.content).toBe(
        "I couldn't process this request right now. Please try again later.",
      );
      expect(reply.content).not.toContain("429");
      expect(verifyEvent(reply)).toBe(true);
      expect(reply.tags.some((tag) => tag[0] === "e" && tag[1] === event.id)).toBe(true);
      expect(ctx.requestRow(event.id)).toMatchObject({
        status: "failed",
        cost_sats: 0,
        provider: null,
        model: null,
      });
    } finally {
      await ctx.cleanup();
    }
  });

  test("formats a private-message prompt with message metadata", () => {
    const user = makeKeypair();
    const prompt = buildPrivateMessagePrompt("  Status?  ", user.pk, "0123456789abcdef", 1_700_000_000);
    expect(prompt).toContain('channel="private"');
    expect(prompt).toContain('id="0123456789ab"');
    expect(prompt).toContain("2023-11-14T22:13:20.000Z");
    expect(prompt).toContain("\nStatus?\n</user_summon>");
  });
});

describe("Nostr mention evaluation & thread hijacking prevention", () => {
  const bot = makeKeypair();
  const alice = makeKeypair();
  const bob = makeKeypair();

  test("extracts NIP-27 nostr:npub1, nostr:nprofile1, and bare @npub1 mentions", () => {
    const nprofile = nip19.nprofileEncode({ pubkey: bob.pk, relays: ["wss://relay.damus.io"] });
    const text = `Hey nostr:${bot.npub} and nostr:${nprofile}, also cc @${alice.npub}!`;
    const extracted = extractInlineMentionedPubkeys(text);
    expect(extracted.has(bot.pk)).toBe(true);
    expect(extracted.has(bob.pk)).toBe(true);
    expect(extracted.has(alice.pk)).toBe(true);
  });

  test("ignores passive thread p-tags when bot is NOT mentioned or directly replied to", () => {
    const passiveReply = finalizeEvent(
      {
        kind: 1,
        created_at: 1_700_000_100,
        tags: [
          ["e", "a".repeat(64), "", "root"],
          ["p", alice.pk],
          ["p", bot.pk],
        ],
        content: "Totally agree with Alice here!",
      },
      bob.sk,
    );

    const decision = evaluateMention({
      event: passiveReply,
      botPubkey: bot.pk,
      aliases: [],
      requireExplicitMention: true,
      allowedPubkeys: new Set(),
      blockedPubkeys: new Set(),
      parentAuthorPubkey: alice.pk,
    });

    expect(decision).toEqual({
      shouldRespond: false,
      skipReason: "passive_thread_ptag",
    });
  });

  test("responds when user explicitly tags nostr:npub1... or replies directly to bot", () => {
    const summon = finalizeEvent(
      {
        kind: 1,
        created_at: 1_700_000_100,
        tags: [["p", bot.pk]],
        content: `nostr:${bot.npub} de que trata este mensaje arriba, es verdad?`,
      },
      alice.sk,
    );

    expect(
      evaluateMention({
        event: summon,
        botPubkey: bot.pk,
        aliases: [],
        requireExplicitMention: true,
        allowedPubkeys: new Set(),
        blockedPubkeys: new Set(),
      }),
    ).toEqual({ shouldRespond: true, triggerReason: "inline_mention" });

    const followUp = finalizeEvent(
      {
        kind: 1,
        created_at: 1_700_000_200,
        tags: [
          ["e", "a".repeat(64), "", "root"],
          ["e", "b".repeat(64), "", "reply"],
          ["p", bot.pk],
        ],
        content: "¿Podés ampliar el segundo punto?",
      },
      alice.sk,
    );

    expect(
      evaluateMention({
        event: followUp,
        botPubkey: bot.pk,
        aliases: [],
        requireExplicitMention: true,
        allowedPubkeys: new Set(),
        blockedPubkeys: new Set(),
        parentAuthorPubkey: bot.pk,
      }),
    ).toEqual({ shouldRespond: true, triggerReason: "direct_reply_to_bot" });
  });
});

describe("NIP-10 child note, NIP-65 inbox relays & XML thread prompt", () => {
  const bot = makeKeypair();
  const alice = makeKeypair();
  const bob = makeKeypair();
  const carol = makeKeypair();

  test("builds valid NIP-10 child note under user's mention", () => {
    const rootPost = finalizeEvent(
      {
        kind: 1,
        created_at: 1_700_000_000,
        tags: [],
        content: "La Gran Muralla China se puede ver a simple vista desde la Luna.",
      },
      alice.sk,
    );

    const bobSummon = finalizeEvent(
      {
        kind: 1,
        created_at: 1_700_000_050,
        tags: [
          ["e", rootPost.id, "wss://nos.lol", "root", alice.pk],
          ["p", alice.pk],
          ["p", bot.pk],
        ],
        content: `nostr:${bot.npub} de que trata este mensaje arriba, es verdad?`,
      },
      bob.sk,
    );

    const childReply = buildSignedReply({
      triggerEvent: bobSummon,
      replyContent: "Es un mito popular: desde la Luna no es visible a simple vista.",
      botPubkey: bot.pk,
      secretKey: bot.sk,
      rootEvent: rootPost,
      defaultRelayHint: "wss://nos.lol",
    });

    expect(verifyEvent(childReply)).toBe(true);
    expect(childReply.tags).toContainEqual(["e", rootPost.id, "wss://nos.lol", "root", alice.pk]);
    expect(childReply.tags).toContainEqual(["e", bobSummon.id, "wss://nos.lol", "reply", bob.pk]);
    expect(childReply.tags).toContainEqual(["p", bob.pk]);
    expect(childReply.tags).toContainEqual(["p", alice.pk]);
    expect(childReply.tags.some((t) => t[0] === "p" && t[1] === bot.pk)).toBe(false);
  });

  test("parses NIP-65 inbox relays excluding write-only relays", () => {
    const nip65 = finalizeEvent(
      {
        kind: 10002,
        created_at: 1_700_000_000,
        tags: [
          ["r", "wss://inbox.alice.example"],
          ["r", "wss://read.alice.example/", "read"],
          ["r", "wss://outbox-only.alice.example", "write"],
        ],
        content: "",
      },
      alice.sk,
    );
    expect(parseNip65InboxRelays(nip65)).toEqual([
      "wss://inbox.alice.example",
      "wss://read.alice.example",
    ]);
  });

  test("uses NIP-65 read/write markers and falls back to bootstrap relays", async () => {
    const nip65 = finalizeEvent(
      {
        kind: 10002,
        created_at: 1_700_000_000,
        tags: [
          ["r", "wss://read.example", "read"],
          ["r", "wss://write.example", "write"],
          ["r", "wss://both.example"],
          ["r", "http://invalid.example", "read"],
        ],
        content: "",
      },
      bot.sk,
    );
    expect(parseNip65RelaySet(nip65)).toEqual({
      readRelays: ["wss://read.example", "wss://both.example"],
      writeRelays: ["wss://write.example", "wss://both.example"],
    });

    const discovered = await resolveBotRelaySet(
      {
        async querySync() {
          return [nip65];
        },
      },
      ["wss://bootstrap.example"],
      bot.pk,
    );
    expect(discovered).toEqual({
      readRelays: ["wss://read.example", "wss://both.example"],
      writeRelays: ["wss://write.example", "wss://both.example"],
      readSource: "nip65",
      writeSource: "nip65",
    });

    const fallback = await resolveBotRelaySet(
      {
        async querySync() {
          return [];
        },
      },
      ["wss://bootstrap.example"],
      bot.pk,
    );
    expect(fallback.readRelays).toEqual(["wss://bootstrap.example"]);
    expect(fallback.writeRelays).toEqual(["wss://bootstrap.example"]);
    expect(fallback.readSource).toBe("env_fallback");
    expect(fallback.writeSource).toBe("env_fallback");
  });

  test("acquires one shared database lock and releases it on stop", () => {
    const dir = mkdtempSync(join(tmpdir(), "asknostr-lock-test-"));
    const path = join(dir, "asknostr.db");
    const first = new DatabaseInstanceLock(path);
    const second = new DatabaseInstanceLock(path);
    try {
      first.acquire();
      expect(() => second.acquire()).toThrow(/Stop the local\/Docker bot/);
      first.release();
      second.acquire();
      second.release();
    } finally {
      first.release();
      second.release();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reconstructs multi-hop thread + quote into structured XML prompt", async () => {
    const quotedAuthor = makeKeypair();
    const quotedNote = finalizeEvent(
      {
        kind: 1,
        created_at: 1_700_000_000,
        tags: [],
        content: "El café frío duplica la memoria a corto plazo según un paper de 2026.",
      },
      quotedAuthor.sk,
    );
    const quotedNevent = nip19.neventEncode({ id: quotedNote.id, relays: ["wss://nos.lol"] });

    const rootNote = finalizeEvent(
      {
        kind: 1,
        created_at: 1_700_000_100,
        tags: [],
        content: "Hilo sobre hábitos de estudio y productividad:",
      },
      alice.sk,
    );

    const parentClaim = finalizeEvent(
      {
        kind: 1,
        created_at: 1_700_000_150,
        tags: [
          ["e", rootNote.id, "wss://nos.lol", "root"],
          ["q", quotedNote.id, "wss://nos.lol"],
        ],
        content: `Miren este dato tremendo: nostr:${quotedNevent}`,
      },
      bob.sk,
    );

    const carolSummon = finalizeEvent(
      {
        kind: 1,
        created_at: 1_700_000_200,
        tags: [
          ["e", rootNote.id, "wss://nos.lol", "root"],
          ["e", parentClaim.id, "wss://nos.lol", "reply"],
          ["p", bob.pk],
          ["p", bot.pk],
        ],
        content: `nostr:${bot.npub} de que trata este mensaje arriba, es verdad?`,
      },
      carol.sk,
    );

    const aliceProfile = finalizeEvent(
      { kind: 0, created_at: 1_700_000_000, tags: [], content: JSON.stringify({ name: "alice" }) },
      alice.sk,
    );
    const bobProfile = finalizeEvent(
      { kind: 0, created_at: 1_700_000_000, tags: [], content: JSON.stringify({ name: "bob" }) },
      bob.sk,
    );

    const eventsById = new Map<string, Event>([
      [quotedNote.id, quotedNote],
      [rootNote.id, rootNote],
      [parentClaim.id, parentClaim],
      [carolSummon.id, carolSummon],
    ]);

    const fakePool = {
      async get(_relays: string[], filter: Filter): Promise<Event | null> {
        const id = filter.ids?.[0];
        return id ? (eventsById.get(id) ?? null) : null;
      },
      async querySync(_relays: string[], filter: Filter): Promise<Event[]> {
        if (filter.kinds?.includes(0)) return [aliceProfile, bobProfile];
        return [];
      },
    };

    expect(extractQuotedEventPointers(parentClaim).map((p) => p.id)).toEqual([quotedNote.id]);

    const resolver = new ThreadResolver({
      pool: fakePool,
      relays: ["wss://nos.lol"],
      maxDepth: 10,
    });

    const thread = await resolver.reconstruct(carolSummon);
    expect(thread.rootEvent?.id).toBe(rootNote.id);
    expect(thread.parentEvent?.id).toBe(parentClaim.id);
    expect(thread.quotedEvents.map((q) => q.event.id)).toEqual([quotedNote.id]);

    const xml = buildThreadContextPrompt(thread, bot.pk, ["asknostr"]);
    expect(xml).toContain('<thread_root author="@alice"');
    expect(xml).toContain('<direct_parent author="@bob"');
    expect(xml).toContain('THIS IS THE EXACT MESSAGE ABOVE THAT THE USER REPLIED TO');
    expect(xml).toContain('<quoted_note');
    expect(xml).toContain('quoted_by="direct_parent"');
    expect(xml).toContain("El café frío duplica la memoria");
    // Bot mention stripped cleanly from <user_summon>:
    expect(xml).toContain(">\nde que trata este mensaje arriba, es verdad?\n</user_summon>");
  });
});

describe("SQLite users/ledger/requests store & agent safety", () => {
  test("creates a consistent, private startup backup before migrations and fails on corruption", () => {
    const dir = mkdtempSync(join(tmpdir(), "asknostr-backup-test-"));
    const dbPath = join(dir, "asknostr.db");
    try {
      const original = new BotStore(dbPath);
      const user = makeKeypair();
      original.upsertUser(user.pk, 1_000);
      original.close();

      const restarted = new BotStore(dbPath, { startupBackup: true });
      const backupPath = restarted.startupBackup?.path;
      expect(backupPath).toBeTruthy();
      expect(existsSync(backupPath!)).toBe(true);
      expect(statSync(backupPath!).mode & 0o777).toBe(0o600);
      const backup = new Database(backupPath!, { readonly: true, create: false });
      try {
        expect(backup.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        expect(backup.query("SELECT pubkey FROM users").get()).toEqual({ pubkey: user.pk });
      } finally {
        backup.close();
      }
      restarted.close();

      const maintenance = new Database(dbPath);
      try {
        createStartupBackup(maintenance, dbPath, {
          retentionCount: 1,
          now: new Date("2026-01-01T00:00:00.000Z"),
        });
        createStartupBackup(maintenance, dbPath, {
          retentionCount: 1,
          now: new Date("2026-01-02T00:00:00.000Z"),
        });
        expect(readdirSync(join(dir, "backups")).filter((name) => name.endsWith(".sqlite"))).toHaveLength(1);
      } finally {
        maintenance.close();
      }

      const corruptDb = new Database(join(dir, "corrupt.db"));
      corruptDb.close();
      writeFileSync(join(dir, "corrupt.db"), "not a SQLite database");
      const invalid = new Database(join(dir, "corrupt.db"));
      expect(() => createStartupBackup(invalid, join(dir, "corrupt.db"))).toThrow(
        "SQLite integrity check failed",
      );
      invalid.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tracks users, idempotent zap top-ups, and request counters", () => {
    const user = makeKeypair();
    const store = new BotStore(":memory:");
    try {
      expect(store.tryClaimEvent("ev1", user.pk, "root1", 1000)).toBe(true);
      expect(store.tryClaimEvent("ev1", user.pk, "root1", 1000)).toBe(false);

      store.markReplied("ev1", "reply1", {
        pubkey: user.pk,
        provider: "opencode:cli",
        model: "opencode/big-pickle",
        latencyMs: 850,
        costSats: 0,
        nowSec: 1001,
      });

      expect(store.countBotRepliesInThread("root1")).toBe(1);
      expect(store.getStats().totalUsers).toBe(1);
      expect(store.getStats().repliedRequests).toBe(1);
      expect(store.getStats().avgLatencyMs).toBe(850);

      // Idempotent Zap credit ledger (ready for future credits mode)
      expect(
        store.creditZapTopup({
          pubkey: user.pk,
          sats: 1000,
          zapReceiptId: "zap_9735_abc",
        }),
      ).toBe(true);
      expect(
        store.creditZapTopup({
          pubkey: user.pk,
          sats: 1000,
          zapReceiptId: "zap_9735_abc",
        }),
      ).toBe(false);
      expect(store.getUserBalanceSats(user.pk)).toBe(1000);
      expect(store.debitForRequest(user.pk, "paid-req", 250, 1001)).toBe(true);
      expect(store.debitForRequest(user.pk, "paid-req", 250, 1001)).toBe(false);
      expect(store.getUserBalanceSats(user.pk)).toBe(750);
      expect(store.refundRequest(user.pk, "paid-req", 250, 1002)).toBe(true);
      expect(store.refundRequest(user.pk, "paid-req", 250, 1002)).toBe(false);
      expect(store.getUserBalanceSats(user.pk)).toBe(1000);
      store.setUserModel(user.pk, "openai", "gpt-test");
      expect(store.getUserModel(user.pk)).toEqual({ provider: "openai", model: "gpt-test" });
    } finally {
      store.close();
    }
  });

  test("stores only unique verified Zap receipts in millisats for transparency totals", () => {
    const store = new BotStore(":memory:");
    const payer = makeKeypair();
    const provider = makeKeypair();
    const receipt = {
      eventId: "zap-receipt-1",
      recipientPubkey: makeKeypair().pk,
      senderPubkey: payer.pk,
      receiptPubkey: provider.pk,
      amountMsats: 21_500,
      createdAt: 1_700_000_100,
    };
    try {
      expect(store.recordVerifiedZapReceipt(receipt)).toBe(true);
      expect(store.getUserBalanceSats(payer.pk)).toBe(0);
      expect(store.recordVerifiedZapReceipt(receipt)).toBe(false);
      expect(
        store.recordVerifiedZapReceipt({
          ...receipt,
          eventId: "zap-receipt-2",
          amountMsats: 10_000,
          createdAt: 1_700_000_200,
        }),
      ).toBe(true);
      expect(store.getZapTransparencyStats()).toEqual({
        receiptCount: 2,
        totalMsats: 31_500,
        latestReceiptAt: 1_700_000_200,
      });
      expect(store.getLastZapReceiptTimestamp()).toBe(1_700_000_200);
      expect(() => store.recordVerifiedZapReceipt({ ...receipt, amountMsats: 0 })).toThrow(
        "positive safe integer",
      );
    } finally {
      store.close();
    }
  });

  test("locks down dangerous OpenCode host tools and supports router failover", async () => {
    const iso = buildOpencodeIsolatedConfig(true) as {
      mcp: object;
      default_agent: string;
      websearch: object | false;
      permissions: Array<{ action: string; resource: string; effect: string }>;
      agents: {
        plan: { permissions: Array<{ action: string; resource: string; effect: string }> };
      };
    };
    expect(iso.mcp).toEqual({});
    expect(iso.default_agent).toBe("plan");
    expect(iso.permissions).toContainEqual({
      action: "*",
      resource: "*",
      effect: "deny",
    });
    expect(iso.permissions).toContainEqual({
      action: "websearch",
      resource: "*",
      effect: "allow",
    });
    expect(iso.permissions.filter((permission) => permission.effect === "allow")).toEqual([
      { action: "websearch", resource: "*", effect: "allow" },
    ]);
    expect(iso.agents.plan.permissions).toContainEqual({
      action: "*",
      resource: "*",
      effect: "deny",
    });
    expect(iso.agents.plan.permissions).toContainEqual({
      action: "websearch",
      resource: "*",
      effect: "allow",
    });
    expect(iso.websearch).toEqual({ provider: "tinyfish" });
    expect((buildOpencodeIsolatedConfig(false) as any).permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
    ]);
    expect((buildOpencodeIsolatedConfig(false) as any).websearch).toBe(false);
    expect((buildOpencodeIsolatedConfig(false) as any).providers).toBeUndefined();
    const isoWithOllama = buildOpencodeIsolatedConfig(false, {
      ollamaBaseUrl: "http://host.docker.internal:11434/",
    }) as any;
    expect(isoWithOllama.providers).toEqual({
      ollama: {
        settings: {
          baseURL: "http://host.docker.internal:11434/v1",
        },
      },
    });
    expect(
      (buildOpencodeIsolatedConfig(false, { ollamaBaseUrl: "http://127.0.0.1:11434/v1" }) as any)
        .providers.ollama.settings.baseURL,
    ).toBe("http://127.0.0.1:11434/v1");
    expect((buildOpencodeIsolatedConfig(false) as any).instructions).toBeUndefined();
    expect(
      (
        buildOpencodeIsolatedConfig(false, {
          instructions: ["/root/.agents/skills/caveman/SKILL.md"],
        }) as any
      ).instructions,
    ).toEqual(["/root/.agents/skills/caveman/SKILL.md"]);

    const jsonl = [
      '{"type":"step_start","part":{"type":"step-start"}}',
      '{"type":"text","part":{"type":"text","text":"pong"}}',
      "not json",
    ].join("\n");
    expect(parseOpencodeJsonOutput(jsonl)).toBe("pong");

    const provider = new OpencodeProvider({
      model: "opencode/big-pickle",
      allowWeb: true,
      cfg: {
        mode: "auto",
        bin: "opencode",
        apiKey: "sk-test",
        zenBaseUrl: "https://opencode.ai/zen/v1",
      },
    });
    expect(provider.resolveMode()).toBe("zen");

    const serverProvider = new OpencodeProvider({
      model: "opencode/big-pickle",
      allowWeb: false,
      cfg: {
        mode: "server",
        bin: "opencode",
        zenBaseUrl: "https://opencode.ai/zen/v1",
        serverUrl: "https://untrusted-server.example",
      },
    });
    await expect(
      serverProvider.generate({
        systemPrompt: "system",
        userPrompt: "prompt",
        timeoutMs: 100,
      }),
    ).rejects.toThrow("strict plan permissions cannot be guaranteed");

    const failingPrimary: AgentProvider = {
      name: "opencode",
      model: "opencode/big-pickle",
      async generate() {
        throw new Error("upstream timeout");
      },
      async healthCheck() {
        return { ok: false, provider: "opencode", detail: "down" };
      },
    };

    const workingFallback: AgentProvider = {
      name: "ollama",
      model: "qwen3.5:4b",
      async generate() {
        return {
          text: sanitizeReplyForNostr("<think>reasoning</think>Respuesta verificada.", 500),
          provider: "ollama",
          model: "qwen3.5:4b",
          latencyMs: 35,
        };
      },
      async healthCheck() {
        return { ok: true, provider: "ollama", detail: "ready" };
      },
    };

    const cfg = loadConfig(
      { AGENT_PROVIDER: "opencode", AGENT_FALLBACK_PROVIDER: "ollama" },
      { requireNostrKey: false },
    );
    const router = new AgentRouter(cfg.agent, {
      primary: failingPrimary,
      fallback: workingFallback,
    });

    const res = await router.answer("<user_summon>hola</user_summon>");
    expect(res.provider).toBe("ollama");
    expect(res.text).toBe("Respuesta verificada.");
  });
});
