import { nip27, type Event } from "nostr-tools";
import type { ProfileInfo, ReconstructedThread } from "./nostr/thread.ts";
import { shortPubkey } from "./nostr/thread.ts";

function escapeXmlAttr(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Converts inline NIP-27 references (`nostr:npub1...`, `nostr:nevent1...`, etc.) into readable `@handle` text.
 * When `stripBotMention` is true, mentions of the bot itself (and configured `@alias` tokens) are removed
 * so `<user_summon>` isolates the user's actual question cleanly.
 */
export function renderNoteBody(
  content: string,
  botPubkey: string,
  profiles: Map<string, ProfileInfo>,
  opts?: { stripBotMention?: boolean; botAliases?: string[] },
): string {
  const botHex = botPubkey.toLowerCase();
  const stripBot = opts?.stripBotMention ?? false;
  let output = "";

  for (const block of nip27.parse(content)) {
    if (block.type === "text") {
      output += block.text;
    } else if (block.type === "reference") {
      const ptr = block.pointer;
      if ("pubkey" in ptr && !("id" in ptr) && !("identifier" in ptr)) {
        const pk = ptr.pubkey.toLowerCase();
        if (pk === botHex) {
          if (!stripBot) {
            output += "@bot(you)";
          }
        } else {
          const prof = profiles.get(pk);
          output += `@${prof?.handle ?? shortPubkey(pk)}`;
        }
      } else if ("id" in ptr && typeof ptr.id === "string") {
        output += `[quoted-note:${ptr.id.slice(0, 10)}]`;
      } else if ("identifier" in ptr && typeof ptr.identifier === "string") {
        output += `[nostr-address:${ptr.identifier}]`;
      }
    } else if (
      block.type === "url" ||
      block.type === "image" ||
      block.type === "video" ||
      block.type === "audio" ||
      block.type === "relay"
    ) {
      output += block.url;
    } else if (block.type === "hashtag") {
      output += `#${block.value}`;
    } else if (block.type === "emoji") {
      output += `:${block.shortcode}:`;
    }
  }

  if (stripBot) {
    // Also strip bare @npub1... pointing to bot or configured @aliases
    output = output.replace(/(?:^|\s)@?(?:npub1|nprofile1)[02-9ac-hj-np-z]{20,}/gi, (token) => {
      return token.toLowerCase().includes(shortPubkey(botHex).slice(0, 8).toLowerCase()) ? " " : token;
    });
    for (const rawAlias of opts?.botAliases ?? []) {
      const alias = rawAlias.replace(/^@/, "").trim();
      if (!alias) continue;
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      output = output.replace(new RegExp(`(?:^|\\s)@${escaped}(?:\\b|:|,|$)`, "gi"), " ");
    }
  }

  return output.replace(/[ \t]{2,}/g, " ").trim();
}

/** Builds the XML-structured prompt for a direct private message (no mention required). */
export function buildPrivateMessagePrompt(
  content: string,
  senderPubkey: string,
  eventId: string,
  createdAt: number,
): string {
  const question = content.trim() || "[User sent an empty private message.]";
  const attrs = [
    `author="@${escapeXmlAttr(shortPubkey(senderPubkey))}"`,
    `timestamp="${new Date(createdAt * 1000).toISOString()}"`,
    `id="${escapeXmlAttr(eventId.slice(0, 12))}"`,
    `channel="private"`,
  ].join(" ");
  return `<user_summon ${attrs}>\n${question}\n</user_summon>`;
}

/**
 * Builds the XML-structured context prompt from a reconstructed Nostr thread.
 * Explicitly distinguishes `<thread_root>`, `<thread_ancestors>`, `<direct_parent>` ("the message above"),
 * `<quoted_notes>`, and `<user_summon>`.
 */
export function buildThreadContextPrompt(
  thread: ReconstructedThread,
  botPubkey: string,
  botAliases: string[] = [],
): string {
  const blocks: string[] = [];

  const authorAttr = (pk: string): string => {
    if (pk.toLowerCase() === botPubkey.toLowerCase()) {
      return "@bot(you)";
    }
    const prof = thread.profiles.get(pk.toLowerCase());
    return `@${prof?.handle ?? shortPubkey(pk)}`;
  };

  const renderXmlNote = (tag: string, ev: Event, extraAttrs: Record<string, string> = {}): string => {
    const attrs: Record<string, string> = {
      author: authorAttr(ev.pubkey),
      timestamp: new Date(ev.created_at * 1000).toISOString(),
      id: ev.id.slice(0, 12),
      ...extraAttrs,
    };
    const attrStr = Object.entries(attrs)
      .map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`)
      .join(" ");
    const body = renderNoteBody(ev.content, botPubkey, thread.profiles) || "(empty note)";
    return `<${tag} ${attrStr}>\n${body}\n</${tag}>`;
  };

  const parent = thread.parentEvent;
  const root = thread.rootEvent;

  if (root && (!parent || root.id !== parent.id)) {
    blocks.push(renderXmlNote("thread_root", root));
  }

  const intermediateAncestors = thread.ancestors.filter(
    (ev) => ev.id !== root?.id && ev.id !== parent?.id,
  );
  if (intermediateAncestors.length > 0) {
    const inner = intermediateAncestors
      .map((ev, idx) => renderXmlNote("note", ev, { step: String(idx + 1) }))
      .join("\n");
    blocks.push(`<thread_ancestors>\n${inner}\n</thread_ancestors>`);
  }

  if (parent) {
    const roleNote =
      root && root.id === parent.id
        ? "THIS IS BOTH THE THREAD ROOT AND THE EXACT MESSAGE ABOVE THAT THE USER REPLIED TO"
        : "THIS IS THE EXACT MESSAGE ABOVE THAT THE USER REPLIED TO";
    blocks.push(renderXmlNote("direct_parent", parent, { context_role: roleNote }));
  }

  if (thread.quotedEvents.length > 0) {
    const inner = thread.quotedEvents
      .map((q) => renderXmlNote("quoted_note", q.event, { quoted_by: q.source }))
      .join("\n");
    blocks.push(`<quoted_notes>\n${inner}\n</quoted_notes>`);
  }

  const cleanedQuestion = renderNoteBody(thread.triggerEvent.content, botPubkey, thread.profiles, {
    stripBotMention: true,
    botAliases,
  });

  const summonAttrs = [
    `author="${escapeXmlAttr(authorAttr(thread.triggerEvent.pubkey))}"`,
    `timestamp="${new Date(thread.triggerEvent.created_at * 1000).toISOString()}"`,
    `id="${thread.triggerEvent.id.slice(0, 12)}"`,
  ].join(" ");

  const effectiveQuestion =
    cleanedQuestion ||
    (parent || thread.quotedEvents.length > 0
      ? "[User mentioned you without extra text: explain what the message above / quoted note is about and evaluate whether its claims are true.]"
      : "[User mentioned you without extra text.]");

  blocks.push(`<user_summon ${summonAttrs}>\n${effectiveQuestion}\n</user_summon>`);

  return blocks.join("\n\n");
}
