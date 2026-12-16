import { isIP } from "node:net";
import { nip57, verifyEvent, type Event } from "nostr-tools";

export interface VerifiedZapReceipt {
  eventId: string;
  recipientPubkey: string;
  senderPubkey: string;
  receiptPubkey: string;
  amountMsats: number;
  createdAt: number;
}

export interface ZapTransparencyStats {
  receiptCount: number;
  totalMsats: number;
  latestReceiptAt: number | null;
}

interface LnurlPayMetadata {
  allowsNostr?: boolean;
  nostrPubkey?: string;
}

function tagValues(event: Event, name: string): string[] {
  return event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1] ?? "");
}

/**
 * NIP-57 receipts are assertions by the LNURL provider, not cryptographic
 * payment proofs. Trust only the pubkey advertised by the recipient's HTTPS
 * LNURL-pay metadata, then verify both the receipt and embedded zap request.
 */
export function validateZapReceipt(
  receipt: Event,
  recipientPubkey: string,
  trustedProviderPubkey: string,
): VerifiedZapReceipt | null {
  if (receipt.kind !== 9735 || receipt.pubkey.toLowerCase() !== trustedProviderPubkey.toLowerCase()) {
    return null;
  }
  try {
    if (!verifyEvent(receipt)) return null;
  } catch {
    return null;
  }

  const recipients = tagValues(receipt, "p");
  const descriptions = tagValues(receipt, "description");
  const invoices = tagValues(receipt, "bolt11");
  const senders = tagValues(receipt, "P");
  if (
    recipients.length !== 1 ||
    recipients[0]?.toLowerCase() !== recipientPubkey.toLowerCase() ||
    descriptions.length !== 1 ||
    invoices.length !== 1 ||
    senders.length > 1
  ) {
    return null;
  }

  const description = descriptions[0]!;
  try {
    if (nip57.validateZapRequest(description) !== null) return null;
  } catch {
    return null;
  }

  let request: Event;
  try {
    request = JSON.parse(description) as Event;
  } catch {
    return null;
  }
  if (request.kind !== 9734 || request.pubkey.length !== 64) return null;
  const requestRecipients = tagValues(request, "p");
  const requestedAmounts = tagValues(request, "amount");
  if (
    requestRecipients.length !== 1 ||
    requestRecipients[0]?.toLowerCase() !== recipientPubkey.toLowerCase() ||
    requestedAmounts.length !== 1 ||
    !/^[1-9]\d*$/.test(requestedAmounts[0] ?? "")
  ) {
    return null;
  }

  const amountMsats = Number(requestedAmounts[0]);
  const invoiceSats = nip57.getSatoshisAmountFromBolt11(invoices[0]!);
  if (
    !Number.isSafeInteger(amountMsats) ||
    !Number.isFinite(invoiceSats) ||
    !Number.isSafeInteger(invoiceSats * 1000) ||
    invoiceSats <= 0 ||
    invoiceSats * 1000 !== amountMsats
  ) {
    return null;
  }

  const senderPubkey = request.pubkey.toLowerCase();
  if (senders.length === 1 && senders[0]?.toLowerCase() !== senderPubkey) return null;

  return {
    eventId: receipt.id,
    recipientPubkey: recipientPubkey.toLowerCase(),
    senderPubkey,
    receiptPubkey: receipt.pubkey.toLowerCase(),
    amountMsats,
    createdAt: receipt.created_at,
  };
}

/**
 * Discover the NIP-57 receipt signing key from the bot's own Nostr profile and
 * its HTTPS LNURL-pay metadata. Remote user content is never used for this URL.
 */
export async function discoverZapReceiptPubkey(
  profile: Event | null,
  expectedBotPubkey: string,
  fetcher: (input: string | URL, init?: RequestInit) => Promise<Response> = fetch,
): Promise<string | null> {
  if (!profile || profile.kind !== 0 || profile.pubkey.toLowerCase() !== expectedBotPubkey.toLowerCase()) {
    return null;
  }
  try {
    if (!verifyEvent(profile)) return null;
  } catch {
    return null;
  }

  let lud16: string;
  try {
    const content = JSON.parse(profile.content) as { lud16?: unknown };
    if (typeof content.lud16 !== "string") return null;
    lud16 = content.lud16.trim();
  } catch {
    return null;
  }

  const match = lud16.match(/^([a-zA-Z0-9._+-]+)@([a-zA-Z0-9.-]+)$/);
  if (!match) return null;
  const [, username, domain] = match;
  if (
    !username ||
    !domain ||
    !domain.includes(".") ||
    domain.startsWith(".") ||
    domain.endsWith(".") ||
    isIP(domain) ||
    domain.toLowerCase() === "localhost" ||
    /\.(?:localhost|local|internal)$/i.test(domain)
  ) {
    return null;
  }

  let response: Response;
  try {
    response = await fetcher(
      `https://${domain}/.well-known/lnurlp/${encodeURIComponent(username)}`,
      { signal: AbortSignal.timeout(10_000), redirect: "error" },
    );
  } catch {
    return null;
  }
  if (!response.ok) return null;

  let metadata: LnurlPayMetadata;
  try {
    metadata = (await response.json()) as LnurlPayMetadata;
  } catch {
    return null;
  }
  if (
    metadata.allowsNostr !== true ||
    typeof metadata.nostrPubkey !== "string" ||
    !/^[0-9a-f]{64}$/i.test(metadata.nostrPubkey)
  ) {
    return null;
  }
  return metadata.nostrPubkey.toLowerCase();
}

export function formatZapTransparency(
  stats: ZapTransparencyStats,
  trustedProviderPubkey: string | null,
): string {
  if (!trustedProviderPubkey) {
    return [
      "Transparencia de Zaps de Nostr (NIP-57)",
      "No se puede verificar la fuente de recibos Lightning ahora mismo; esto no significa que se hayan recibido 0 sats.",
    ].join("\n");
  }

  const sats = stats.totalMsats / 1000;
  const formattedSats = new Intl.NumberFormat("es-ES", {
    maximumFractionDigits: 3,
  }).format(sats);
  const latest = stats.latestReceiptAt
    ? new Date(stats.latestReceiptAt * 1000).toISOString()
    : "ninguno registrado";
  return [
    "Transparencia de Zaps de Nostr (NIP-57)",
    `Recibos verificados registrados: ${stats.receiptCount}`,
    `Importe acumulado registrado: ${formattedSats} sats`,
    `Último recibo registrado: ${latest}`,
    `Fuente autorizada: proveedor LNURL ${trustedProviderPubkey.slice(0, 12)}…`,
    "Esto suma recibos NIP-57 observados en nuestros relays; no es el saldo de la wallet y el historial puede ser incompleto.",
  ].join("\n");
}
