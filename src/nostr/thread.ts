import { finalizeEvent, nip19, type Event, type SimplePool } from "nostr-tools";
import type { EventPointer } from "nostr-tools/nip19";
import { extractQuotedEventPointers, resolveParentPointer, resolveThreadRootId } from "./mention.ts";

export interface ProfileInfo {
  pubkey: string;
  handle: string;
  nip05?: string;
}

export interface QuotedNoteEntry {
  event: Event;
  source: "user_summon" | "direct_parent" | "thread_root";
}

export interface ReconstructedThread {
  rootEvent?: Event;
  parentEvent?: Event;
  ancestors: Event[];
  quotedEvents: QuotedNoteEntry[];
  triggerEvent: Event;
  profiles: Map<string, ProfileInfo>;
}

export interface BotRelaySet {
  readRelays: string[];
  writeRelays: string[];
  readSource: "nip65" | "env_fallback";
  writeSource: "nip65" | "env_fallback";
}

interface CachedProfile {
  info: ProfileInfo;
  expiresAt: number;
}

interface CachedRelays {
  relays: string[];
  expiresAt: number;
}

const CACHE_TTL_MS = 15 * 60 * 1000;

export function shortPubkey(pubkey: string): string {
  try {
    const npub = nip19.npubEncode(pubkey);
    return `${npub.slice(0, 10)}…${npub.slice(-4)}`;
  } catch {
    return `${pubkey.slice(0, 8)}…`;
  }
}

export function parseProfileEvent(pubkey: string, profileEvent?: Event | null): ProfileInfo {
  if (!profileEvent?.content) {
    return { pubkey, handle: shortPubkey(pubkey) };
  }
  try {
    const meta = JSON.parse(profileEvent.content) as {
      display_name?: string;
      displayName?: string;
      name?: string;
      nip05?: string;
    };
    const rawName = (meta.name || meta.display_name || meta.displayName || "").trim();
    const handle = rawName ? rawName.slice(0, 40) : shortPubkey(pubkey);
    return {
      pubkey,
      handle,
      nip05: meta.nip05?.trim() || undefined,
    };
  } catch {
    return { pubkey, handle: shortPubkey(pubkey) };
  }
}

/**
 * Extracts up to `maxRelays` NIP-65 inbox (read) relays from a kind:10002 event.
 * Per NIP-65, `["r", url]` (both read+write) and `["r", url, "read"]` accept incoming mentions,
 * whereas `["r", url, "write"]` is outbox-only.
 */
export function parseNip65InboxRelays(event?: Event | null, maxRelays = 4): string[] {
  if (!event) return [];
  const inbox: string[] = [];
  const seen = new Set<string>();

  for (const tag of event.tags) {
    if (tag[0] !== "r" || !tag[1]) continue;
    const marker = tag[2]?.toLowerCase();
    if (marker === "write") continue;

    const url = tag[1].trim().replace(/\/+$/, "");
    if (!url.startsWith("wss://") && !url.startsWith("ws://")) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    inbox.push(url);
    if (inbox.length >= maxRelays) break;
  }

  return inbox;
}

/** Parse a bot's NIP-65 list into relays for subscriptions and publishing. */
export function parseNip65RelaySet(event?: Event | null, maxRelays = 12): {
  readRelays: string[];
  writeRelays: string[];
} {
  if (!event || event.kind !== 10002) return { readRelays: [], writeRelays: [] };

  const read: string[] = [];
  const write: string[] = [];
  for (const tag of event.tags) {
    if (tag[0] !== "r" || !tag[1]) continue;
    const url = tag[1].trim().replace(/\/+$/, "");
    if (!url.startsWith("wss://") && !url.startsWith("ws://")) continue;

    const marker = tag[2]?.toLowerCase();
    if (!marker || marker === "read") read.push(url);
    if (!marker || marker === "write") write.push(url);
  }

  return {
    readRelays: mergeRelays([], read).slice(0, maxRelays),
    writeRelays: mergeRelays([], write).slice(0, maxRelays),
  };
}

/** NIP-17 uses kind:10050 and `relay` tags for private-message inbox relays. */
export function parseNip17RelayList(event?: Event | null, maxRelays = 4): string[] {
  if (!event || event.kind !== 10050) return [];
  const relayUrls = event.tags
    .filter((tag) => tag[0] === "relay" && tag[1])
    .map((tag) => tag[1]!);
  return mergeRelays([], relayUrls).slice(0, maxRelays);
}

export function buildNip17RelayListEvent(
  secretKey: Uint8Array,
  relays: string[],
  createdAt = Math.floor(Date.now() / 1000),
): Event {
  const validRelays = mergeRelays([], relays).slice(0, 3);
  if (validRelays.length === 0) {
    throw new Error("At least one valid relay is required for a NIP-17 inbox list");
  }
  return finalizeEvent(
    {
      kind: 10050,
      created_at: createdAt,
      tags: validRelays.map((url) => ["relay", url]),
      content: "",
    },
    secretKey,
  );
}

export async function resolveNip17Relays(
  pool: Pick<SimplePool, "querySync">,
  seedRelays: string[],
  pubkey: string,
  maxRelays = 4,
): Promise<string[]> {
  try {
    const events = await pool.querySync(
      seedRelays,
      { kinds: [10050], authors: [pubkey], limit: 10 },
      { maxWait: 3_500 },
    );
    const latest = events
      .filter((event) => event.kind === 10050 && event.pubkey.toLowerCase() === pubkey.toLowerCase())
      .sort((a, b) => b.created_at - a.created_at)[0];
    return parseNip17RelayList(latest, maxRelays);
  } catch {
    // NIP-17 requires a published kind:10050 list; never fall back to NIP-65.
    return [];
  }
}

/**
 * Discover the bot's latest NIP-65 list using configured seed relays.
 * NOSTR_RELAYS remain the bootstrap and per-direction fallback.
 */
export async function resolveBotRelaySet(
  pool: Pick<SimplePool, "querySync">,
  seedRelays: string[],
  pubkey: string,
  maxRelays = 12,
): Promise<BotRelaySet> {
  let discovered = { readRelays: [] as string[], writeRelays: [] as string[] };
  try {
    const events = await pool.querySync(
      seedRelays,
      { kinds: [10002], authors: [pubkey], limit: 10 },
      { maxWait: 3_500 },
    );
    const latest = events
      .filter((event) => event.kind === 10002 && event.pubkey.toLowerCase() === pubkey.toLowerCase())
      .sort((a, b) => b.created_at - a.created_at)[0];
    discovered = parseNip65RelaySet(latest, maxRelays);
  } catch {
    // Use seed relays as fallback if relay discovery is unavailable.
  }

  const fallback = mergeRelays([], seedRelays).slice(0, maxRelays);
  return {
    readRelays: discovered.readRelays.length ? discovered.readRelays : fallback,
    writeRelays: discovered.writeRelays.length ? discovered.writeRelays : fallback,
    readSource: discovered.readRelays.length ? "nip65" : "env_fallback",
    writeSource: discovered.writeRelays.length ? "nip65" : "env_fallback",
  };
}

export function mergeRelays(baseRelays: string[], extra?: string[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of [...baseRelays, ...(extra ?? [])]) {
    const trimmed = raw.trim().replace(/\/+$/, "");
    if (!trimmed.startsWith("wss://") && !trimmed.startsWith("ws://")) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    merged.push(trimmed);
  }
  return merged;
}

export class ThreadResolver {
  private readonly pool: Pick<SimplePool, "get" | "querySync">;
  private readonly baseRelays: string[];
  private readonly maxDepth: number;
  private readonly profileCache = new Map<string, CachedProfile>();
  private readonly inboxRelayCache = new Map<string, CachedRelays>();
  private readonly privateMessageRelayCache = new Map<string, CachedRelays>();

  constructor(opts: {
    pool: Pick<SimplePool, "get" | "querySync">;
    relays: string[];
    maxDepth: number;
  }) {
    this.pool = opts.pool;
    this.baseRelays = opts.relays;
    this.maxDepth = opts.maxDepth;
  }

  async fetchEvent(ptr: EventPointer): Promise<Event | undefined> {
    const relays = mergeRelays(this.baseRelays, ptr.relays);
    const ev = await this.pool.get(relays, { ids: [ptr.id] }, { maxWait: 4_500 });
    return ev ?? undefined;
  }

  async fetchUserInboxRelays(pubkey: string): Promise<string[]> {
    const pk = pubkey.toLowerCase();
    const now = Date.now();
    const cached = this.inboxRelayCache.get(pk);
    if (cached && cached.expiresAt > now) {
      return cached.relays;
    }

    try {
      const events = await this.pool.querySync(
        this.baseRelays,
        { kinds: [10002], authors: [pk] },
        { maxWait: 3_000 },
      );
      let newest: Event | undefined;
      for (const ev of events) {
        if (!newest || ev.created_at > newest.created_at) {
          newest = ev;
        }
      }
      const relays = parseNip65InboxRelays(newest, 4);
      this.inboxRelayCache.set(pk, { relays, expiresAt: now + CACHE_TTL_MS });
      return relays;
    } catch {
      return [];
    }
  }

  async fetchUserPrivateMessageRelays(pubkey: string): Promise<string[]> {
    const pk = pubkey.toLowerCase();
    const now = Date.now();
    const cached = this.privateMessageRelayCache.get(pk);
    if (cached && cached.expiresAt > now) return cached.relays;

    const relays = await resolveNip17Relays(this.pool, this.baseRelays, pk);
    this.privateMessageRelayCache.set(pk, { relays, expiresAt: now + CACHE_TTL_MS });
    return relays;
  }

  async reconstruct(triggerEvent: Event): Promise<ReconstructedThread> {
    const ancestorsReverse: Event[] = [];
    const seenIds = new Set<string>([triggerEvent.id]);

    let currentPtr = resolveParentPointer(triggerEvent);
    let parentEvent: Event | undefined;

    while (currentPtr && ancestorsReverse.length < this.maxDepth) {
      if (seenIds.has(currentPtr.id)) break;
      seenIds.add(currentPtr.id);

      const fetched = await this.fetchEvent(currentPtr);
      if (!fetched) break;

      if (!parentEvent) {
        parentEvent = fetched;
      }
      ancestorsReverse.push(fetched);
      currentPtr = resolveParentPointer(fetched);
    }

    // Ensure root event is fetched even if an intermediate reply was missing from our relays
    const rootId = resolveThreadRootId(triggerEvent);
    if (rootId !== triggerEvent.id && !seenIds.has(rootId)) {
      const rootFetched = await this.fetchEvent({ id: rootId });
      if (rootFetched) {
        seenIds.add(rootId);
        ancestorsReverse.push(rootFetched);
      }
    }

    const ancestors = ancestorsReverse.reverse();
    const rootEvent =
      ancestors.find((e) => e.id === rootId) ?? (ancestors.length > 0 ? ancestors[0] : undefined);

    // Collect quoted notes from trigger, direct parent, and root
    const quoteCandidates: Array<{ ptr: EventPointer; source: QuotedNoteEntry["source"] }> = [
      ...extractQuotedEventPointers(triggerEvent).map((ptr) => ({
        ptr,
        source: "user_summon" as const,
      })),
      ...(parentEvent
        ? extractQuotedEventPointers(parentEvent).map((ptr) => ({
            ptr,
            source: "direct_parent" as const,
          }))
        : []),
      ...(rootEvent && rootEvent.id !== parentEvent?.id
        ? extractQuotedEventPointers(rootEvent).map((ptr) => ({
            ptr,
            source: "thread_root" as const,
          }))
        : []),
    ];

    const quotedEvents: QuotedNoteEntry[] = [];
    for (const candidate of quoteCandidates.slice(0, 4)) {
      if (seenIds.has(candidate.ptr.id)) continue;
      seenIds.add(candidate.ptr.id);
      const qEv = await this.fetchEvent(candidate.ptr);
      if (qEv) {
        quotedEvents.push({ event: qEv, source: candidate.source });
      }
    }

    // Resolve kind:0 profiles for all involved pubkeys
    const pubkeys = new Set<string>([triggerEvent.pubkey.toLowerCase()]);
    for (const ev of ancestors) pubkeys.add(ev.pubkey.toLowerCase());
    for (const q of quotedEvents) pubkeys.add(q.event.pubkey.toLowerCase());
    for (const tag of triggerEvent.tags) {
      if (tag[0] === "p" && tag[1] && /^[0-9a-fA-F]{64}$/.test(tag[1])) {
        pubkeys.add(tag[1].toLowerCase());
      }
    }

    const profiles = await this.fetchProfiles(Array.from(pubkeys));

    return {
      rootEvent,
      parentEvent,
      ancestors,
      quotedEvents,
      triggerEvent,
      profiles,
    };
  }

  private async fetchProfiles(pubkeys: string[]): Promise<Map<string, ProfileInfo>> {
    const now = Date.now();
    const result = new Map<string, ProfileInfo>();
    const missing: string[] = [];

    for (const pk of pubkeys) {
      const cached = this.profileCache.get(pk);
      if (cached && cached.expiresAt > now) {
        result.set(pk, cached.info);
      } else {
        missing.push(pk);
      }
    }

    if (missing.length > 0) {
      try {
        const events = await this.pool.querySync(
          this.baseRelays,
          { kinds: [0], authors: missing },
          { maxWait: 3_500 },
        );
        const newestByAuthor = new Map<string, Event>();
        for (const ev of events) {
          const author = ev.pubkey.toLowerCase();
          const prev = newestByAuthor.get(author);
          if (!prev || ev.created_at > prev.created_at) {
            newestByAuthor.set(author, ev);
          }
        }
        for (const pk of missing) {
          const info = parseProfileEvent(pk, newestByAuthor.get(pk));
          this.profileCache.set(pk, { info, expiresAt: now + CACHE_TTL_MS });
          result.set(pk, info);
        }
      } catch {
        for (const pk of missing) {
          result.set(pk, { pubkey: pk, handle: shortPubkey(pk) });
        }
      }
    }

    return result;
  }
}
