import {
  finalizeEvent,
  nip10,
  nip19,
  nip27,
  type Event,
  type EventTemplate,
  type VerifiedEvent,
} from "nostr-tools";
import type { EventPointer } from "nostr-tools/nip19";

const BARE_BECH32_MENTION_RE = /(?:^|[\s(@])((?:npub1|nprofile1)[02-9ac-hj-np-z]{20,})/gi;

/**
 * Extracts all pubkeys explicitly mentioned inline inside note content,
 * supporting both NIP-27 (`nostr:npub1...`, `nostr:nprofile1...`) and bare `@npub1...` text.
 */
export function extractInlineMentionedPubkeys(content: string): Set<string> {
  const mentioned = new Set<string>();

  for (const block of nip27.parse(content)) {
    if (block.type === "reference") {
      const ptr = block.pointer;
      if ("pubkey" in ptr && !("id" in ptr) && !("identifier" in ptr)) {
        mentioned.add(ptr.pubkey.toLowerCase());
      }
    }
  }

  for (const match of content.matchAll(BARE_BECH32_MENTION_RE)) {
    const token = match[1]?.toLowerCase();
    if (!token) continue;
    try {
      const decoded = nip19.decode(token);
      if (decoded.type === "npub") {
        mentioned.add(decoded.data.toLowerCase());
      } else if (decoded.type === "nprofile") {
        mentioned.add(decoded.data.pubkey.toLowerCase());
      }
    } catch {
      // Ignore malformed bech32 tokens
    }
  }

  return mentioned;
}

/**
 * Extracts quoted event pointers from both `q` tags (NIP-18/NIP-10) and inline `nostr:note1...` / `nostr:nevent1...` URIs.
 */
export function extractQuotedEventPointers(event: Pick<Event, "tags" | "content">): EventPointer[] {
  const byId = new Map<string, EventPointer>();

  const parsed = nip10.parse(event);
  for (const q of parsed.quotes) {
    byId.set(q.id, q);
  }

  for (const block of nip27.parse(event.content)) {
    if (block.type === "reference" && "id" in block.pointer) {
      const existing = byId.get(block.pointer.id);
      if (!existing) {
        byId.set(block.pointer.id, block.pointer);
      }
    }
  }

  return Array.from(byId.values());
}

export function hasAliasMention(content: string, aliases: string[]): boolean {
  if (aliases.length === 0) return false;
  for (const rawAlias of aliases) {
    const alias = rawAlias.replace(/^@/, "").trim();
    if (!alias) continue;
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?:^|\\s)@${escaped}(?:\\b|$)`, "i");
    if (re.test(content)) return true;
  }
  return false;
}

export function resolveThreadRootId(event: Pick<Event, "id" | "tags">): string {
  const parsed = nip10.parse(event);
  return parsed.root?.id ?? parsed.reply?.id ?? event.id;
}

export function resolveParentPointer(event: Pick<Event, "tags">): EventPointer | undefined {
  const parsed = nip10.parse(event);
  return parsed.reply ?? parsed.root;
}

export interface MentionDecisionInput {
  event: Event;
  botPubkey: string;
  aliases: string[];
  requireExplicitMention: boolean;
  allowedPubkeys: Set<string>;
  blockedPubkeys: Set<string>;
  parentAuthorPubkey?: string;
}

export type MentionDecision =
  | { shouldRespond: true; triggerReason: "inline_mention" | "alias_mention" | "direct_reply_to_bot" | "p_tag" }
  | { shouldRespond: false; skipReason: string };

/**
 * Determines whether the bot should answer a kind-1 event.
 * Crucially avoids hijacking threads where Nostr clients automatically propagate `p` tags
 * to every subsequent message in a thread unless the bot was explicitly summoned or directly replied to.
 */
export function evaluateMention(input: MentionDecisionInput): MentionDecision {
  const {
    event,
    botPubkey,
    aliases,
    requireExplicitMention,
    allowedPubkeys,
    blockedPubkeys,
    parentAuthorPubkey,
  } = input;

  const botHex = botPubkey.toLowerCase();
  const authorHex = event.pubkey.toLowerCase();

  if (event.kind !== 1) {
    return { shouldRespond: false, skipReason: "unsupported_kind" };
  }

  if (authorHex === botHex) {
    return { shouldRespond: false, skipReason: "self_event" };
  }

  if (blockedPubkeys.has(authorHex)) {
    return { shouldRespond: false, skipReason: "blocked_pubkey" };
  }

  if (allowedPubkeys.size > 0 && !allowedPubkeys.has(authorHex)) {
    return { shouldRespond: false, skipReason: "not_in_allowlist" };
  }

  const inlineMentions = extractInlineMentionedPubkeys(event.content);
  if (inlineMentions.has(botHex)) {
    return { shouldRespond: true, triggerReason: "inline_mention" };
  }

  if (hasAliasMention(event.content, aliases)) {
    return { shouldRespond: true, triggerReason: "alias_mention" };
  }

  if (parentAuthorPubkey && parentAuthorPubkey.toLowerCase() === botHex) {
    return { shouldRespond: true, triggerReason: "direct_reply_to_bot" };
  }

  if (!requireExplicitMention) {
    const hasPTag = event.tags.some(
      (t) => t[0] === "p" && t[1]?.toLowerCase() === botHex,
    );
    if (hasPTag) {
      return { shouldRespond: true, triggerReason: "p_tag" };
    }
  }

  return { shouldRespond: false, skipReason: "passive_thread_ptag" };
}

export interface BuildReplyOptions {
  triggerEvent: Event;
  replyContent: string;
  botPubkey: string;
  secretKey: Uint8Array;
  rootEvent?: Event;
  defaultRelayHint?: string;
  nowSec?: number;
}

/**
 * Builds and signs a NIP-10 compliant kind:1 reply event.
 */
export function buildSignedReply(opts: BuildReplyOptions): VerifiedEvent {
  const {
    triggerEvent,
    replyContent,
    botPubkey,
    secretKey,
    rootEvent,
    defaultRelayHint = "",
    nowSec = Math.floor(Date.now() / 1000),
  } = opts;

  const botHex = botPubkey.toLowerCase();
  const parsed = nip10.parse(triggerEvent);
  const existingRootPtr = parsed.root ?? parsed.reply;

  const tags: string[][] = [];

  if (!existingRootPtr || existingRootPtr.id === triggerEvent.id) {
    // Trigger event itself is the root of the thread
    tags.push(["e", triggerEvent.id, defaultRelayHint, "root", triggerEvent.pubkey]);
  } else {
    const rootRelay = existingRootPtr.relays?.[0] ?? defaultRelayHint;
    const rootAuthor = rootEvent?.pubkey ?? existingRootPtr.author ?? "";
    const rootTag = ["e", existingRootPtr.id, rootRelay, "root"];
    if (rootAuthor) rootTag.push(rootAuthor);
    tags.push(rootTag);

    tags.push(["e", triggerEvent.id, defaultRelayHint, "reply", triggerEvent.pubkey]);
  }

  // Collect participant pubkeys (`p` tags): trigger author first, then thread participants (excluding bot)
  const seenPubkeys = new Set<string>();
  const addParticipant = (pk: string | undefined) => {
    if (!pk) return;
    const lower = pk.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(lower)) return;
    if (lower === botHex || seenPubkeys.has(lower)) return;
    if (seenPubkeys.size >= 16) return;
    seenPubkeys.add(lower);
    tags.push(["p", lower]);
  };

  addParticipant(triggerEvent.pubkey);
  if (rootEvent) addParticipant(rootEvent.pubkey);
  for (const tag of triggerEvent.tags) {
    if (tag[0] === "p" && tag[1]) {
      addParticipant(tag[1]);
    }
  }

  const template: EventTemplate = {
    kind: 1,
    created_at: nowSec,
    tags,
    content: replyContent,
  };

  return finalizeEvent(template, secretKey);
}
