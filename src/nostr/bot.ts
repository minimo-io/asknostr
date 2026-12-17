import {
  SimplePool,
  finalizeEvent,
  nip04,
  nip17,
  nip19,
  verifyEvent,
  type Event,
} from "nostr-tools";
import type { SubCloser } from "nostr-tools/pool";
import type { AgentProviderName, AppConfig, AvailableModel } from "../config.ts";
import { DatabaseInstanceLock } from "../instance-lock.ts";
import { AgentRouter } from "../llm/index.ts";
import { logger } from "../logger.ts";
import { buildPrivateMessagePrompt, buildThreadContextPrompt } from "../prompt.ts";
import { BotStore } from "../store.ts";
import {
  formatCommandHelp,
  formatModels,
  formatUnknownCommand,
  formatUserStats,
  parsePrivateBotCommand,
  parsePublicBotCommand,
} from "./commands.ts";
import {
  buildSignedReply,
  evaluateMention,
  resolveParentPointer,
  resolveThreadRootId,
} from "./mention.ts";
import {
  ThreadResolver,
  buildNip17RelayListEvent,
  mergeRelays,
  resolveBotRelaySet,
} from "./thread.ts";
import {
  discoverZapReceiptPubkey,
  formatZapTransparency,
  validateZapReceipt,
} from "./zaps.ts";

const GENERIC_FAILURE_RESPONSE = "I couldn't process this request right now. Please try again later.";

type PrivateRumor = ReturnType<typeof nip17.unwrapEvent>;
type WorkItem =
  | { channel: "public"; event: Event }
  | {
      channel: "private";
      event: Event;
      senderPubkey: string;
      content: string;
      replyToEventId: string;
      createdAt: number;
      protocol: "nip17" | "nip04";
    };

export function selectRunnableWorkItemIndex(
  localQueue: boolean[],
  activeLocalRequests: number,
  maxLocalRequests: number,
): number {
  return localQueue.findIndex((isLocal) => !isLocal || activeLocalRequests < maxLocalRequests);
}

export class AskNostrBot {
  private readonly config: AppConfig;
  private readonly store: BotStore;
  private readonly agent: AgentRouter;
  private readonly pool: SimplePool;
  private threads: ThreadResolver;
  private readonly instanceLock: DatabaseInstanceLock;
  private readRelays: string[];
  private writeRelays: string[];
  private privateMessageRelays: string[] = [];
  private sub?: SubCloser;
  private privateSub?: SubCloser;
  private legacyPrivateSub?: SubCloser;
  private zapReceiptSub?: SubCloser;
  private zapReceiptPubkey: string | null = null;
  private readonly queue: WorkItem[] = [];
  private activeLocalRequests = 0;
  private readonly maxConcurrentLocalRequests = 3;
  private stopping = false;

  constructor(config: AppConfig) {
    this.config = config;
    this.instanceLock = new DatabaseInstanceLock(config.dbPath);
    this.instanceLock.acquire();
    try {
      this.store = new BotStore(config.dbPath, { startupBackup: true });
      if (this.store.startupBackup?.path) {
        logger.info("Created and verified startup SQLite backup", {
          path: this.store.startupBackup.path,
          retained: this.store.startupBackup.retained,
        });
      }
      this.agent = new AgentRouter(config.agent);
      this.pool = new SimplePool({
        enablePing: true,
        enableReconnect: true,
      });
      this.readRelays = config.nostr.relays;
      this.writeRelays = config.nostr.relays;
      this.threads = new ThreadResolver({
        pool: this.pool,
        relays: config.nostr.relays,
        maxDepth: config.nostr.maxThreadDepth,
      });
    } catch (err) {
      this.instanceLock.release();
      throw err;
    }
  }

  async start(): Promise<void> {
    const health = await this.agent.healthCheck();
    for (const h of health) {
      if (h.ok) {
        logger.info("Agent provider ready", { provider: h.provider, detail: h.detail });
      } else {
        logger.warn("Agent provider health warning", { provider: h.provider, detail: h.detail });
      }
    }

    const relaySet = await resolveBotRelaySet(
      this.pool,
      this.config.nostr.relays,
      this.config.nostr.pubkey,
    );
    if (relaySet.readSource === "env_fallback") {
      logger.warn("No NIP-65 read relays found; using NOSTR_RELAYS fallback");
    }
    if (relaySet.writeSource === "env_fallback") {
      logger.warn("No NIP-65 write relays found; using NOSTR_RELAYS fallback");
    }
    this.readRelays = relaySet.readRelays;
    this.writeRelays = relaySet.writeRelays;
    const lookupRelays = mergeRelays(this.readRelays, this.config.nostr.relays);
    this.threads = new ThreadResolver({
      pool: this.pool,
      relays: lookupRelays,
      maxDepth: this.config.nostr.maxThreadDepth,
    });

    this.privateMessageRelays = await this.threads.fetchUserPrivateMessageRelays(
      this.config.nostr.pubkey,
    );
    if (this.privateMessageRelays.length === 0) {
      // A bot without a published inbox is undiscoverable to NIP-17 clients.
      // Use the configured bootstrap relays and publish the missing NIP-17 list.
      this.privateMessageRelays = mergeRelays([], this.config.nostr.relays).slice(0, 3);
      if (this.privateMessageRelays.length > 0) {
        const relayListEvent = buildNip17RelayListEvent(
          this.config.nostr.secretKey,
          this.privateMessageRelays,
        );
        const publishResults = await Promise.allSettled(
          this.pool.publish(mergeRelays(this.writeRelays, this.privateMessageRelays), relayListEvent),
        );
        const accepted = publishResults.filter((result) => result.status === "fulfilled").length;
        if (accepted === 0) {
          logger.error(
            "Could not publish the bot's NIP-17 inbox list (kind:10050); private messaging will not work until a relay accepts it",
            { relays: this.privateMessageRelays },
          );
          this.privateMessageRelays = [];
        } else {
          logger.info("Published bot NIP-17 inbox list (kind:10050)", {
            relays: this.privateMessageRelays,
            relaysAccepted: `${accepted}/${publishResults.length}`,
            eventId: relayListEvent.id,
          });
        }
      }
      if (this.privateMessageRelays.length === 0) {
        logger.warn("No NIP-17 inbox relays available; private commands and receipts are unavailable");
      }
    }

    try {
      const profiles = await this.pool.querySync(lookupRelays, {
        kinds: [0],
        authors: [this.config.nostr.pubkey],
        limit: 10,
      });
      const profile = profiles.sort((a, b) => b.created_at - a.created_at)[0] ?? null;
      this.zapReceiptPubkey = await discoverZapReceiptPubkey(profile, this.config.nostr.pubkey);
    } catch (err) {
      logger.warn("Could not resolve the bot's NIP-57 receipt provider", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (this.zapReceiptPubkey) {
      logger.info("Resolved trusted NIP-57 receipt provider", {
        pubkey: this.zapReceiptPubkey,
      });
      const zapCheckpoint = this.store.getLastZapReceiptTimestamp();
      this.zapReceiptSub = this.pool.subscribeMany(
        mergeRelays(this.readRelays, this.config.nostr.relays),
        {
          kinds: [9735],
          authors: [this.zapReceiptPubkey],
          "#p": [this.config.nostr.pubkey],
          // Re-scan one day on each restart so late-published receipts are
          // collected; event-ID uniqueness makes the overlap safe.
          since: Math.max(0, (zapCheckpoint ?? 0) - 24 * 60 * 60),
        },
        {
          onevent: (event: Event) => this.handleZapReceipt(event),
          oneose: () => logger.info("NIP-57 Zap receipt initial sync complete"),
        },
      );
    } else {
      logger.warn(
        "NIP-57 Zap totals are unavailable: the bot profile's LNURL-pay provider did not advertise a trusted receipt key",
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const minSince = nowSec - this.config.nostr.lookbackSeconds;
    const checkpoint = this.store.getLastSeenEventTimestamp();
    const since = checkpoint !== null ? Math.max(minSince, checkpoint - 5) : minSince;

    logger.info("Starting asknostr listener", {
      npub: this.config.nostr.npub,
      pubkey: this.config.nostr.pubkey,
      bootstrapRelays: this.config.nostr.relays,
      readRelays: this.readRelays,
      writeRelays: this.writeRelays,
      readRelaySource: relaySet.readSource,
      writeRelaySource: relaySet.writeSource,
      privateMessageRelays: this.privateMessageRelays,
      provider: this.config.agent.provider,
      model: this.config.agent.model,
      modelPrices: this.config.agent.availableModels.map((model) => ({
        model: model.model,
        priceSats: model.priceSats,
      })),
      fallback: this.config.agent.fallbackProvider ?? "none",
      dryRun: this.config.nostr.dryRun,
      since: new Date(since * 1000).toISOString(),
    });

    this.sub = this.pool.subscribeMany(
      this.readRelays,
      {
        kinds: [1],
        "#p": [this.config.nostr.pubkey],
        since,
      },
      {
        onevent: (event: Event) => {
          this.enqueue(event);
        },
        oneose: () => {
          logger.info("Relay initial sync complete (EOSE); watching live mentions...");
        },
      },
    );

    if (this.privateMessageRelays.length > 0) {
      // NIP-59 randomizes gift-wrap timestamps up to two days into the past.
      this.privateSub = this.pool.subscribeMany(
        this.privateMessageRelays,
        {
          kinds: [1059],
          "#p": [this.config.nostr.pubkey],
          since: Math.max(0, nowSec - 2 * 24 * 60 * 60 - 300),
        },
        {
          onevent: (wrap: Event) => this.enqueuePrivate(wrap),
          oneose: () => logger.info("NIP-17 inbox initial sync complete; watching private commands..."),
        },
      );
    }

    // Some Nostr clients still send legacy NIP-04 DMs (kind:4). Keep this
    // compatibility path so those messages are answered in the same format.
    this.legacyPrivateSub = this.pool.subscribeMany(
      this.readRelays,
      {
        kinds: [4],
        "#p": [this.config.nostr.pubkey],
        since: Math.max(0, nowSec - Math.max(this.config.nostr.lookbackSeconds, 2 * 24 * 60 * 60)),
      },
      {
        onevent: (event: Event) => this.enqueueLegacyPrivate(event),
        oneose: () => logger.info("NIP-04 inbox initial sync complete; watching legacy private messages..."),
      },
    );
  }

  private handleZapReceipt(event: Event): void {
    const trustedProvider = this.zapReceiptPubkey;
    if (!trustedProvider) return;
    const verified = validateZapReceipt(event, this.config.nostr.pubkey, trustedProvider);
    if (!verified) {
      logger.debug("Ignored an invalid NIP-57 Zap receipt", { eventId: event.id });
      return;
    }

    try {
      if (this.store.recordVerifiedZapReceipt(verified)) {
        logger.info("Recorded verified NIP-57 Zap receipt", {
          eventId: event.id,
          amountMsats: verified.amountMsats,
          sender: verified.senderPubkey,
        });
      }
    } catch (err) {
      logger.error("Could not persist a verified NIP-57 Zap receipt", {
        eventId: event.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private enqueue(event: Event): void {
    if (this.stopping) return;
    if (event.pubkey.toLowerCase() === this.config.nostr.pubkey.toLowerCase()) return;
    if (this.store.hasProcessed(event.id)) return;

    this.queue.push({ channel: "public", event });
    this.pumpQueue();
  }

  private enqueuePrivate(wrap: Event): void {
    if (this.stopping || wrap.kind !== 1059) return;
    if (!wrap.tags.some((tag) => tag[0] === "p" && tag[1]?.toLowerCase() === this.config.nostr.pubkey)) {
      return;
    }

    let rumor: PrivateRumor;
    try {
      rumor = nip17.unwrapEvent(wrap, this.config.nostr.secretKey);
    } catch (err) {
      logger.debug("Ignored an invalid or undecryptable NIP-17 gift wrap", {
        eventId: wrap.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (
      rumor.kind !== 14 ||
      rumor.pubkey.toLowerCase() === this.config.nostr.pubkey.toLowerCase() ||
      !rumor.tags.some((tag) => tag[0] === "p" && tag[1]?.toLowerCase() === this.config.nostr.pubkey)
    ) {
      return;
    }
    if (this.store.hasProcessed(wrap.id)) return;

    this.queue.push({
      channel: "private",
      event: wrap,
      senderPubkey: rumor.pubkey.toLowerCase(),
      content: rumor.content,
      replyToEventId: rumor.id,
      createdAt: rumor.created_at,
      protocol: "nip17",
    });
    this.pumpQueue();
  }

  private enqueueLegacyPrivate(event: Event): void {
    if (
      this.stopping ||
      event.kind !== 4 ||
      event.pubkey.toLowerCase() === this.config.nostr.pubkey.toLowerCase() ||
      !verifyEvent(event) ||
      !event.tags.some((tag) => tag[0] === "p" && tag[1]?.toLowerCase() === this.config.nostr.pubkey) ||
      this.store.hasProcessed(event.id)
    ) {
      return;
    }

    try {
      const content = nip04.decrypt(this.config.nostr.secretKey, event.pubkey, event.content);
      this.queue.push({
        channel: "private",
        event,
        senderPubkey: event.pubkey.toLowerCase(),
        content,
        replyToEventId: event.id,
        createdAt: event.created_at,
        protocol: "nip04",
      });
      this.pumpQueue();
    } catch (err) {
      logger.warn("Ignored an undecryptable NIP-04 direct message", {
        eventId: event.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private pumpQueue(): void {
    while (!this.stopping && this.queue.length > 0) {
      const localQueue = this.queue.map((item) => this.usesLocalModel(item));
      const nextIndex = selectRunnableWorkItemIndex(
        localQueue,
        this.activeLocalRequests,
        this.maxConcurrentLocalRequests,
      );
      if (nextIndex < 0) return;
      const [next] = this.queue.splice(nextIndex, 1);
      if (!next) break;
      const isLocalRequest = localQueue[nextIndex] ?? false;
      if (isLocalRequest) this.activeLocalRequests++;
      const task =
        next.channel === "public"
          ? this.handleEvent(next.event)
          : this.handlePrivateMessage(next);
      task
        .catch((err) => {
          logger.error("Unhandled error processing Nostr event", {
            eventId: next.event.id,
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          if (isLocalRequest) this.activeLocalRequests--;
          this.pumpQueue();
        });
    }
  }

  private usesLocalModel(item: WorkItem): boolean {
    const content = item.channel === "private" ? item.content : item.event.content;
    const command =
      item.channel === "private"
        ? parsePrivateBotCommand(content)
        : parsePublicBotCommand(content, this.config.nostr.pubkey, this.config.nostr.aliases);
    if (command || !content.trim()) return false;

    const pubkey =
      item.channel === "private" ? item.senderPubkey : item.event.pubkey.toLowerCase();
    const preference = this.store.getUserModel(pubkey);
    const selectedModel = preference
      ? this.config.agent.availableModels.find(
          (model) => model.provider === preference.provider && model.model === preference.model,
        )
      : this.config.agent.availableModels[0];
    return selectedModel?.provider === "ollama" || selectedModel?.model.startsWith("ollama/") === true;
  }

  private async handlePrivateMessage(
    item: Extract<WorkItem, { channel: "private" }>,
  ): Promise<void> {
    const { event, senderPubkey: pubkey, content, replyToEventId, createdAt, protocol } = item;
    if (this.config.nostr.blockedPubkeys.has(pubkey)) return;
    if (this.config.nostr.allowedPubkeys.size > 0 && !this.config.nostr.allowedPubkeys.has(pubkey)) {
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !this.store.tryClaimEvent(event.id, pubkey, event.id, nowSec, {
        eventCreatedAt: event.created_at,
      })
    ) {
      return;
    }

    let chargedSats = 0;
    let responseSent = false;
    try {
      const recentCount = this.store.countRecentRepliesForPubkey(pubkey, nowSec - 60);
      if (recentCount >= this.config.nostr.rateLimitPerMinute) {
        this.store.markSkipped(event.id, "rate_limited");
        return;
      }

      this.store.upsertUser(pubkey, nowSec);
      const command = parsePrivateBotCommand(content);
      const { activeModel } = this.resolveUserModel(pubkey);
      let response: string;
      let answer: Awaited<ReturnType<AgentRouter["answer"]>> | undefined;
      let isAiRequest = false;
      if (command?.kind === "help") {
        response = formatCommandHelp(true, this.config.agent.availableModels);
      } else if (command?.kind === "status") {
        response = formatUserStats(
          this.store.getUserRequestStats(pubkey),
          this.getAccountBalanceLabel(pubkey),
        );
      } else if (command?.kind === "transparency") {
        response = formatZapTransparency(
          this.store.getZapTransparencyStats(),
          this.zapReceiptPubkey,
        );
      } else if (command?.kind === "models") {
        response = formatModels(this.config.agent.availableModels, activeModel);
      } else if (command?.kind === "config") {
         response = `Current model: ${activeModel ? `${activeModel.label} — ${activeModel.priceSats} sats` : this.config.agent.model}.\nUse /models, then /config/model N to change it.`;
      } else if (command?.kind === "config_model") {
        const model = this.config.agent.availableModels[command.index - 1];
        if (!model) {
           response = `Invalid number. Choose an index from 1 to ${this.config.agent.availableModels.length} using /models.`;
        } else {
          this.store.setUserModel(pubkey, model.provider, model.model, nowSec);
           response = `Model updated: ${model.label} — ${model.priceSats} sats.`;
        }
      } else if (command?.kind === "unknown") {
        response = formatUnknownCommand(command.name, true, this.config.agent.availableModels);
      } else {
        const question = content.trim();
        if (!question) {
          response = "Send a question to chat with the AI, or use /help for commands.";
        } else {
          isAiRequest = true;
          const prompt = buildPrivateMessagePrompt(
            question,
            pubkey,
            replyToEventId,
            createdAt,
          );
          const result = await this.answerWithModelBilling(
            pubkey,
            event.id,
            prompt,
            nowSec,
            "private",
          );
          response = result.responseContent;
          answer = result.answer;
          chargedSats = result.chargedSats;
        }
      }

      const sent = await this.sendPrivateMessage(pubkey, response, replyToEventId, protocol);
      if (!sent) {
        if (chargedSats > 0) {
          this.refundChargedRequest(pubkey, event.id, chargedSats, nowSec);
          chargedSats = 0;
        }
        this.store.markFailed(event.id, `No compatible private-message relays available for ${protocol} response`);
        return;
      }

      responseSent = true;
      const finalCostSats = chargedSats;
      this.store.markReplied(event.id, sent.recipientEventId, {
        pubkey,
        provider: answer?.provider,
        model: answer?.model,
        latencyMs: answer?.latencyMs,
        costSats: finalCostSats,
        nowSec,
      });
      chargedSats = 0;
      logger.info(isAiRequest ? "Completed private message" : "Completed private command", {
        protocol,
        eventId: event.id,
        author: nip19.npubEncode(pubkey),
        command: command?.kind ?? (isAiRequest ? "chat" : "empty"),
        provider: answer?.provider,
        model: answer?.model,
        latencyMs: answer?.latencyMs,
        costSats: finalCostSats,
      });
    } catch (err) {
      if (chargedSats > 0) {
        this.refundChargedRequest(pubkey, event.id, chargedSats, nowSec);
        chargedSats = 0;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.store.markFailed(event.id, msg);
      logger.error("Failed to process private message", {
        eventId: event.id,
        error: msg,
      });
      if (!responseSent) {
        await this.sendPrivateFailureNotice(pubkey, replyToEventId, protocol);
      }
    }
  }

  private resolveUserModel(pubkey: string): {
    activeModel?: AvailableModel;
    selectedOverride?: { provider: AgentProviderName; model: string };
  } {
    const preference = this.store.getUserModel(pubkey);
    const selectedModel = preference
      ? this.config.agent.availableModels.find(
          (model) => model.provider === preference.provider && model.model === preference.model,
        )
      : undefined;
    return {
      activeModel: selectedModel ?? this.config.agent.availableModels[0],
      selectedOverride: selectedModel
        ? { provider: selectedModel.provider, model: selectedModel.model }
        : undefined,
    };
  }

  private refundChargedRequest(pubkey: string, eventId: string, sats: number, nowSec: number): void {
    try {
      this.store.refundRequest(pubkey, eventId, sats, nowSec);
    } catch (refundErr) {
      logger.error("Could not refund failed paid request", {
        eventId,
        error: refundErr instanceof Error ? refundErr.message : String(refundErr),
      });
    }
  }

  private async sendPrivateFailureNotice(
    pubkey: string,
    replyToEventId: string,
    protocol: "nip17" | "nip04",
  ): Promise<void> {
    try {
      const sent = await this.sendPrivateMessage(
        pubkey,
        GENERIC_FAILURE_RESPONSE,
        replyToEventId,
        protocol,
      );
      if (!sent) {
        logger.warn("Could not send private failure notice", {
          recipient: nip19.npubEncode(pubkey),
          protocol,
        });
      }
    } catch (noticeErr) {
      logger.warn("Could not send private failure notice", {
        recipient: nip19.npubEncode(pubkey),
        protocol,
        error: noticeErr instanceof Error ? noticeErr.message : String(noticeErr),
      });
    }
  }

  private async sendPublicFailureNotice(
    event: Event,
    rootEvent: Event | undefined,
    nowSec: number,
  ): Promise<void> {
    if (this.config.nostr.dryRun) return;
    try {
      const failureReply = buildSignedReply({
        triggerEvent: event,
        replyContent: GENERIC_FAILURE_RESPONSE,
        botPubkey: this.config.nostr.pubkey,
        secretKey: this.config.nostr.secretKey,
        rootEvent,
        defaultRelayHint: this.writeRelays[0] ?? this.config.nostr.relays[0] ?? "",
      });
      const userInboxRelays = this.config.nostr.outboxNip65Delivery
        ? await this.threads.fetchUserInboxRelays(event.pubkey)
        : [];
      const targetRelays = mergeRelays(this.writeRelays, userInboxRelays);
      const outcomes = await Promise.allSettled(this.pool.publish(targetRelays, failureReply));
      const succeeded = outcomes.filter((outcome) => outcome.status === "fulfilled").length;
      if (succeeded === 0) {
        logger.warn("Could not publish failure reply to any relay", {
          eventId: event.id,
          replyId: failureReply.id,
        });
        return;
      }
      logger.info("Published failure reply", {
        inReplyTo: event.id,
        replyId: failureReply.id,
        relaysAccepted: `${succeeded}/${targetRelays.length}`,
      });
    } catch (noticeErr) {
      logger.warn("Could not publish failure reply", {
        eventId: event.id,
        error: noticeErr instanceof Error ? noticeErr.message : String(noticeErr),
      });
    }
  }

  private async answerWithModelBilling(
    pubkey: string,
    eventId: string,
    prompt: string,
    nowSec: number,
    channel: "public" | "private",
  ): Promise<{
    responseContent: string;
    answer?: Awaited<ReturnType<AgentRouter["answer"]>>;
    chargedSats: number;
  }> {
    const { activeModel, selectedOverride } = this.resolveUserModel(pubkey);
    const priceSats = activeModel?.priceSats ?? 0;
    if (priceSats > 0 && !this.config.billing.freeAccessPubkeys.has(pubkey)) {
      if (!this.store.debitForRequest(pubkey, eventId, priceSats, nowSec)) {
        return {
          responseContent: `Insufficient credits. Price for this model: ${priceSats} sats. Check /status${channel === "public" ? " in a DM" : ""}.`,
          chargedSats: 0,
        };
      }
      try {
        const answer = await this.agent.answer(prompt, selectedOverride);
        return { responseContent: answer.text, answer, chargedSats: priceSats };
      } catch (err) {
        this.refundChargedRequest(pubkey, eventId, priceSats, nowSec);
        throw err;
      }
    }
    const answer = await this.agent.answer(prompt, selectedOverride);
    return { responseContent: answer.text, answer, chargedSats: 0 };
  }

  private getAccountBalanceLabel(pubkey: string): string {
    const allModelsFree = this.config.agent.availableModels.every((model) => model.priceSats === 0);
    if (
      allModelsFree ||
      this.config.billing.freeAccessPubkeys.has(pubkey)
    ) {
      return "Free account";
    }
    return `${this.store.getUserBalanceSats(pubkey)} sats`;
  }

  private async sendPrivateMessage(
    recipientPubkey: string,
    content: string,
    replyToEventId?: string,
    preferredProtocol?: "nip17" | "nip04",
  ): Promise<{ recipientEventId: string } | undefined> {
    const nip17Relays = await this.threads.fetchUserPrivateMessageRelays(recipientPubkey);
    const nip04Relays =
      nip17Relays.length === 0
        ? await this.threads.fetchUserInboxRelays(recipientPubkey)
        : [];
    const protocol = preferredProtocol ?? (nip17Relays.length > 0 ? "nip17" : "nip04");

    if (protocol === "nip04") {
      const relays = mergeRelays(
        nip04Relays.length > 0 ? nip04Relays : this.config.nostr.relays,
      );
      if (relays.length === 0) return undefined;
      const response = finalizeEvent(
        {
          kind: 4,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ["p", recipientPubkey],
            ...(replyToEventId ? [["e", replyToEventId]] : []),
          ],
          content: nip04.encrypt(this.config.nostr.secretKey, recipientPubkey, content),
        },
        this.config.nostr.secretKey,
      );
      const outcomes = await Promise.allSettled(this.pool.publish(relays, response));
      const accepted = outcomes.filter((outcome) => outcome.status === "fulfilled").length;
      if (accepted === 0) return undefined;
      logger.info("Published NIP-04 private response", {
        recipient: nip19.npubEncode(recipientPubkey),
        eventId: response.id,
        relaysAccepted: `${accepted}/${relays.length}`,
      });
      return { recipientEventId: response.id };
    }

    if (nip17Relays.length === 0 || this.privateMessageRelays.length === 0) {
      logger.warn("Skipped NIP-17 message because a participant has no kind:10050 relay list", {
        recipient: nip19.npubEncode(recipientPubkey),
        recipientRelayListFound: nip17Relays.length > 0,
        botRelayListFound: this.privateMessageRelays.length > 0,
      });
      return undefined;
    }

    const recipientRelays = nip17Relays;
    const relayHint = recipientRelays[0];
    const wraps = nip17.wrapManyEvents(
      this.config.nostr.secretKey,
      [{ publicKey: recipientPubkey, relayUrl: relayHint }],
      content,
      undefined,
      replyToEventId ? { eventId: replyToEventId, relayUrl: relayHint } : undefined,
    );
    let recipientEventId: string | undefined;
    let recipientAccepted = 0;

    for (const wrapped of wraps) {
      const destination = wrapped.tags.find((tag) => tag[0] === "p")?.[1]?.toLowerCase();
      const isRecipientCopy = destination === recipientPubkey.toLowerCase();
      const relays = isRecipientCopy ? recipientRelays : this.privateMessageRelays;
      const outcomes = await Promise.allSettled(this.pool.publish(relays, wrapped));
      const succeeded = outcomes.filter((outcome) => outcome.status === "fulfilled").length;
      if (isRecipientCopy) {
        recipientEventId = wrapped.id;
        recipientAccepted = succeeded;
      } else if (succeeded === 0) {
        logger.warn("NIP-17 sender archive copy was not accepted by any bot DM relay");
      }
    }

    if (!recipientEventId || recipientAccepted === 0) {
      logger.warn("NIP-17 recipient message was not accepted by any recipient DM relay", {
        recipient: nip19.npubEncode(recipientPubkey),
      });
      return undefined;
    }
    return { recipientEventId };
  }

  async handleEvent(event: Event): Promise<void> {
    const rootId = resolveThreadRootId(event);
    const parentPtr = resolveParentPointer(event);
    const nowSec = Math.floor(Date.now() / 1000);

    const recentCount = this.store.countRecentRepliesForPubkey(
      event.pubkey.toLowerCase(),
      nowSec - 60,
    );

    if (
      !this.store.tryClaimEvent(event.id, event.pubkey.toLowerCase(), rootId, nowSec, {
        parentId: parentPtr?.id,
        eventCreatedAt: event.created_at,
      })
    ) {
      return;
    }

    let chargedSats = 0;
    let replyPublished = false;
    let rootEvent: Event | undefined;
    try {
      let parentEvent: Event | undefined;
      if (parentPtr) {
        parentEvent = await this.threads.fetchEvent(parentPtr);
      }

      const decision = evaluateMention({
        event,
        botPubkey: this.config.nostr.pubkey,
        aliases: this.config.nostr.aliases,
        requireExplicitMention: this.config.nostr.requireExplicitMention,
        allowedPubkeys: this.config.nostr.allowedPubkeys,
        blockedPubkeys: this.config.nostr.blockedPubkeys,
        parentAuthorPubkey: parentEvent?.pubkey,
      });

      if (!decision.shouldRespond) {
        this.store.markSkipped(event.id, decision.skipReason);
        logger.debug("Skipped event", { eventId: event.id, reason: decision.skipReason });
        return;
      }

      if (recentCount >= this.config.nostr.rateLimitPerMinute) {
        this.store.markSkipped(event.id, "rate_limited");
        logger.warn("Rate limit exceeded for pubkey", {
          eventId: event.id,
          pubkey: event.pubkey,
          recentCount,
        });
        return;
      }

      const threadReplies = this.store.countBotRepliesInThread(rootId);
      if (threadReplies >= this.config.nostr.maxBotRepliesPerThread) {
        this.store.markSkipped(event.id, "max_thread_replies_reached");
        logger.warn("Max bot replies reached in thread", {
          eventId: event.id,
          rootId,
          threadReplies,
        });
        return;
      }

      this.store.upsertUser(event.pubkey, nowSec);
      const command = parsePublicBotCommand(
        event.content,
        this.config.nostr.pubkey,
        this.config.nostr.aliases,
      );
      let responseContent: string;
      let answer: Awaited<ReturnType<AgentRouter["answer"]>> | undefined;

      logger.info("Processing Nostr mention", {
        eventId: event.id,
        nevent: nip19.neventEncode({ id: event.id, relays: this.config.nostr.relays.slice(0, 2) }),
        trigger: decision.triggerReason,
        author: nip19.npubEncode(event.pubkey),
      });

      if (command?.kind === "help") {
        responseContent = formatCommandHelp(false, this.config.agent.availableModels);
      } else if (command?.kind === "status") {
        responseContent = formatUserStats(
          this.store.getUserRequestStats(event.pubkey),
          this.getAccountBalanceLabel(event.pubkey),
        );
      } else if (command?.kind === "transparency") {
        responseContent = formatZapTransparency(
          this.store.getZapTransparencyStats(),
          this.zapReceiptPubkey,
        );
      } else if (command?.kind === "unknown") {
        responseContent = formatUnknownCommand(command.name, false, this.config.agent.availableModels);
      } else if (["models", "config", "config_model"].includes(command?.kind ?? "")) {
         responseContent = "That command is available by DM only. Send /help in a private message.";
      } else {
        const reconstructed = await this.threads.reconstruct(event);
        rootEvent = reconstructed.rootEvent;
        const contextPrompt = buildThreadContextPrompt(
          reconstructed,
          this.config.nostr.pubkey,
          this.config.nostr.aliases,
        );
        const result = await this.answerWithModelBilling(
          event.pubkey,
          event.id,
          contextPrompt,
          nowSec,
          "public",
        );
        responseContent = result.responseContent;
        answer = result.answer;
        chargedSats = result.chargedSats;
      }

      const signedReply = buildSignedReply({
        triggerEvent: event,
        replyContent: responseContent,
        botPubkey: this.config.nostr.pubkey,
        secretKey: this.config.nostr.secretKey,
        rootEvent,
        defaultRelayHint: this.writeRelays[0] ?? this.config.nostr.relays[0] ?? "",
      });

      if (this.config.nostr.dryRun) {
        if (chargedSats) {
          this.store.refundRequest(event.pubkey, event.id, chargedSats, nowSec);
          chargedSats = 0;
        }
        this.store.markReplied(event.id, signedReply.id, {
          pubkey: event.pubkey,
          provider: answer?.provider,
          model: answer?.model,
          latencyMs: answer?.latencyMs,
          costSats: 0,
          nowSec,
        });
        logger.info("[DRY_RUN] Generated child reply (not published)", {
          inReplyTo: event.id,
          replyId: signedReply.id,
          provider: answer?.provider ?? "command",
          model: answer?.model ?? "stats",
          latencyMs: answer?.latencyMs ?? 0,
          replyPreview: responseContent.slice(0, 280),
        });
        return;
      }

      const userInboxRelays = this.config.nostr.outboxNip65Delivery
        ? await this.threads.fetchUserInboxRelays(event.pubkey)
        : [];
      const targetRelays = mergeRelays(this.writeRelays, userInboxRelays);

      const publishPromises = this.pool.publish(targetRelays, signedReply);
      const outcomes = await Promise.allSettled(publishPromises);
      const succeeded = outcomes.filter((o) => o.status === "fulfilled").length;

      if (succeeded === 0) {
        const errors = outcomes
          .filter((o): o is PromiseRejectedResult => o.status === "rejected")
          .map((o) => String(o.reason));
        throw new Error(`Failed to publish reply to any relay: ${errors.join("; ")}`);
      }

      replyPublished = true;
      this.store.markReplied(event.id, signedReply.id, {
        pubkey: event.pubkey,
        provider: answer?.provider,
        model: answer?.model,
        latencyMs: answer?.latencyMs,
        costSats: chargedSats,
        nowSec,
      });
      chargedSats = 0;

      logger.info("Published Nostr child reply", {
        inReplyTo: event.id,
        replyId: signedReply.id,
        nevent: nip19.neventEncode({
          id: signedReply.id,
          relays: targetRelays.slice(0, 2),
        }),
        relaysAccepted: `${succeeded}/${targetRelays.length}`,
        provider: answer?.provider ?? "command",
        model: answer?.model ?? "stats",
        latencyMs: answer?.latencyMs ?? 0,
      });

      try {
        const receipt =
          command?.kind === "help"
            ? "The /help command is complete. Its result is in the thread."
            : command?.kind === "transparency"
              ? "The /transparency command is complete. Its result is in the thread."
            : command?.kind === "status"
              ? "The /status command is complete. Its result is in the thread."
            : command?.kind === "unknown"
              ? "The command request is complete. I replied in the thread."
              : "Your request is complete. I posted the reply in the thread.";
        await this.sendPrivateMessage(event.pubkey, receipt, signedReply.id);
      } catch (err) {
        logger.warn("Could not send private completion receipt", {
          eventId: event.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } catch (err) {
      if (chargedSats > 0) {
        this.refundChargedRequest(event.pubkey, event.id, chargedSats, nowSec);
        chargedSats = 0;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.store.markFailed(event.id, msg);
      logger.error("Failed to process mention", {
        eventId: event.id,
        error: msg,
      });
      if (!replyPublished) {
        await this.sendPublicFailureNotice(event, rootEvent, nowSec);
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    logger.info("Shutting down asknostr...");
    try {
      this.sub?.close("shutdown");
      this.privateSub?.close("shutdown");
      this.legacyPrivateSub?.close("shutdown");
      this.zapReceiptSub?.close("shutdown");
      this.pool.close(
        mergeRelays(this.config.nostr.relays, [
          ...this.readRelays,
          ...this.writeRelays,
          ...this.privateMessageRelays,
        ]),
      );
      this.pool.destroy();
      await this.agent.close();
    } finally {
      try {
        this.store.close();
      } finally {
        this.instanceLock.release();
      }
    }
  }
}
