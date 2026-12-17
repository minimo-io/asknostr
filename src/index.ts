#!/usr/bin/env bun
import {
  SimplePool,
  generateSecretKey,
  getPublicKey,
  nip19,
} from "nostr-tools";
import { bytesToHex } from "nostr-tools/utils";
import { loadConfig } from "./config.ts";
import { AgentRouter } from "./llm/index.ts";
import { logger } from "./logger.ts";
import { AskNostrBot } from "./nostr/bot.ts";
import {
  ThreadResolver,
  mergeRelays,
  resolveBotRelaySet,
  resolveNip17Relays,
} from "./nostr/thread.ts";
import { buildThreadContextPrompt } from "./prompt.ts";
import { BotStore } from "./store.ts";

function printHelp(): void {
  console.log(`asknostr v1.0.0 — Self-hosted Grok-style Nostr AI responder

Usage:
  bun run start                                  Start listening & replying on Nostr relays
  bun run keygen                                 Generate a fresh Nostr keypair (nsec / npub)
  bun run doctor                                 Verify env config, SQLite DB, and agent provider health
  bun run stats                                  Show user & request metrics from SQLite
  bun run ask "<prompt>"                         Test your configured AGENT_PROVIDER & AGENT_AVAILABLE_MODELS locally
  bun run ask --event <nevent1...|note1...|hex>  Reconstruct any live Nostr thread & simulate a reply
`);
}

function cmdKeygen(): void {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const nsec = nip19.nsecEncode(sk);
  const npub = nip19.npubEncode(pk);

  console.log("Generated new Nostr identity:\n");
  console.log(`  npub (public):   ${npub}`);
  console.log(`  pubkey (hex):    ${pk}`);
  console.log(`  nsec (private):  ${nsec}`);
  console.log(`  secret (hex):    ${bytesToHex(sk)}`);
  console.log("\nAdd this to your .env file:");
  console.log(`  NOSTR_SECRET_KEY=${nsec}`);
}

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function cmdDoctor(): Promise<void> {
  const hasSecret = Boolean(process.env.NOSTR_SECRET_KEY?.trim());
  const config = loadConfig(process.env, { requireNostrKey: hasSecret });

  console.log("=== asknostr doctor ===\n");
  if (hasSecret) {
    console.log(`[OK] Nostr identity -> ${config.nostr.npub}`);
  } else {
    console.log(`[WARN] NOSTR_SECRET_KEY is not set yet (run: bun run keygen)`);
  }
  console.log(
    `[OK] NOSTR_RELAYS bootstrap/fallback (${config.nostr.relays.length}): ${config.nostr.relays.join(", ")}`,
  );
  const relayPool = new SimplePool();
  try {
    const relaySet = await resolveBotRelaySet(
      relayPool,
      config.nostr.relays,
      config.nostr.pubkey,
    );
    console.log(
      `[OK] Bot read relays (${relaySet.readSource}): ${relaySet.readRelays.join(", ")}`,
    );
    console.log(
      `[OK] Bot write relays (${relaySet.writeSource}): ${relaySet.writeRelays.join(", ")}`,
    );
    const privateMessageRelays = await resolveNip17Relays(
      relayPool,
      mergeRelays(relaySet.readRelays, config.nostr.relays),
      config.nostr.pubkey,
    );
    if (privateMessageRelays.length > 0) {
      console.log(`[OK] Bot NIP-17 relays (kind:10050): ${privateMessageRelays.join(", ")}`);
    } else {
      console.log(
        "[WARN] No bot NIP-17 relay list (kind:10050); private commands and receipts are unavailable until one is published",
      );
    }
  } finally {
    relayPool.close(config.nostr.relays);
    relayPool.destroy();
  }
  console.log(
    `[OK] Prompt source: ${config.agent.systemPromptSource} (${config.agent.systemPrompt.length} chars)`,
  );
  console.log(
    `[OK] Models: ${config.agent.availableModels.map((model) => `${model.label} (${model.priceSats} sats)`).join(", ")} | NIP-65 user inbox delivery: ${config.nostr.outboxNip65Delivery}`,
  );

  try {
    const store = new BotStore(config.dbPath);
    const stats = store.getStats();
    store.close();
    console.log(
      `[OK] SQLite store writable at ${config.dbPath} (users: ${stats.totalUsers}, replies: ${stats.repliedRequests})`,
    );
  } catch (err) {
    console.log(
      `[FAIL] SQLite store error at ${config.dbPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
  }

  const router = new AgentRouter(config.agent);
  try {
    const statuses = await router.healthCheck();
    for (const st of statuses) {
      console.log(`[${st.ok ? "OK" : "WARN"}] Agent (${st.provider}): ${st.detail}`);
      if (!st.ok && st.provider.startsWith(config.agent.provider)) {
        process.exitCode = 1;
      }
    }
  } finally {
    await router.close();
  }
}

function cmdStats(): void {
  const hasSecret = Boolean(process.env.NOSTR_SECRET_KEY?.trim());
  const config = loadConfig(process.env, { requireNostrKey: hasSecret });
  const store = new BotStore(config.dbPath);
  try {
    const st = store.getStats();
    console.log("=== asknostr stats ===\n");
    console.log(`  Database:          ${config.dbPath}`);
    console.log(
      `  Models:            ${config.agent.availableModels.map((model) => `${model.label}:${model.priceSats}`).join(", ")}`,
    );
    console.log(`  Unique users:      ${st.totalUsers}`);
    console.log(`  Replied mentions:  ${st.repliedRequests}`);
    console.log(`  Skipped events:    ${st.skippedRequests}`);
    console.log(`  Failed events:     ${st.failedRequests}`);
    console.log(`  Avg latency:       ${st.avgLatencyMs !== null ? `${st.avgLatencyMs} ms` : "n/a"}`);
    console.log(
      `  Last checkpoint:   ${st.lastEventTimestamp ? new Date(st.lastEventTimestamp * 1000).toISOString() : "n/a"}`,
    );
  } finally {
    store.close();
  }
}

function decodeEventTarget(raw: string): { id: string; relays?: string[] } {
  const cleaned = raw.trim().replace(/^nostr:/i, "");
  if (cleaned.startsWith("nevent1") || cleaned.startsWith("note1")) {
    const decoded = nip19.decode(cleaned);
    if (decoded.type === "note") {
      return { id: decoded.data };
    }
    if (decoded.type === "nevent") {
      return { id: decoded.data.id, relays: decoded.data.relays };
    }
  }
  if (/^[0-9a-fA-F]{64}$/.test(cleaned)) {
    return { id: cleaned.toLowerCase() };
  }
  throw new Error(
    `Invalid event identifier "${raw}" (expected nevent1..., note1..., or 64-char hex ID).`,
  );
}

async function cmdAsk(args: string[]): Promise<void> {
  const hasSecret = Boolean(process.env.NOSTR_SECRET_KEY?.trim());
  const config = loadConfig(process.env, { requireNostrKey: hasSecret });
  const eventArg = parseFlag(args, "--event");

  const router = new AgentRouter(config.agent);
  const pool = new SimplePool();

  try {
    let promptText: string;

    if (eventArg) {
      const target = decodeEventTarget(eventArg);
      const resolver = new ThreadResolver({
        pool,
        relays: mergeRelays(
          (await resolveBotRelaySet(pool, config.nostr.relays, config.nostr.pubkey)).readRelays,
          config.nostr.relays,
        ),
        maxDepth: config.nostr.maxThreadDepth,
      });
      const fetched = await resolver.fetchEvent(target);
      if (!fetched) {
        throw new Error(`Could not find event ${target.id} on configured relays.`);
      }
      const reconstructed = await resolver.reconstruct(fetched);
      promptText = buildThreadContextPrompt(
        reconstructed,
        config.nostr.pubkey,
        config.nostr.aliases,
      );
      console.log(
        `--- Reconstructed Thread (${reconstructed.ancestors.length} ancestors, ${reconstructed.quotedEvents.length} quotes) ---\n`,
      );
      console.log(promptText);
      console.log("\n--- Generating Reply ---\n");
    } else {
      const text = args.join(" ").trim();
      if (!text) {
        console.error(
          'Usage: bun run ask "<question>" OR bun run ask --event <nevent1...|note1...|hex>',
        );
        process.exit(1);
      }
      promptText = `<user_summon author="@cli_tester" timestamp="${new Date().toISOString()}" id="local_cli">\n${text}\n</user_summon>`;
    }

    const res = await router.answer(promptText);
    console.log(res.text);
    console.log(`\n[provider=${res.provider} model=${res.model} latency=${res.latencyMs}ms]`);
  } finally {
    pool.close(config.nostr.relays);
    pool.destroy();
    await router.close();
  }
}

async function cmdStart(): Promise<void> {
  const config = loadConfig(process.env, { requireNostrKey: true });
  const bot = new AskNostrBot(config);

  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}`);
    await bot.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    await bot.start();
  } catch (err) {
    await bot.stop();
    throw err;
  }
}

async function main(): Promise<void> {
  const [subcommand = "start", ...rest] = process.argv.slice(2);

  switch (subcommand) {
    case "start":
      await cmdStart();
      break;
    case "keygen":
      cmdKeygen();
      break;
    case "doctor":
      await cmdDoctor();
      break;
    case "stats":
      cmdStats();
      break;
    case "ask":
      await cmdAsk(rest);
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      console.error(`Unknown command "${subcommand}".\n`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  logger.error("Fatal error", {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
