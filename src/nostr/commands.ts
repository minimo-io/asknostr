import { nip19 } from "nostr-tools";
import type { AvailableModel } from "../config.ts";

export type ParsedBotCommand =
  | { kind: "help" }
  | { kind: "status" }
  | { kind: "transparency" }
  | { kind: "models" }
  | { kind: "config" }
  | { kind: "config_model"; index: number }
  | { kind: "unknown"; name: string };

export const BOT_COMMANDS = [
  {
    kind: "help",
    name: "help",
    description: "Shows this command list.",
  },
  {
    kind: "status",
    name: "status",
    description: "Shows your request totals and balance or free-account status.",
  },
  {
    kind: "transparency",
    name: "transparency",
    description: "Shows the balance for the project. Zap to keep it online.",
  },
  {
    kind: "models",
    name: "models",
    description: "Lists models enabled for selection.",
  },
  {
    kind: "config",
    name: "config",
    description: "Shows your selected model.",
  },
  {
    kind: "config_model",
    name: "config/model N",
    description: "Selects model number N.",
  },
] as const;

function stripBotMention(
  content: string,
  botPubkey: string,
  aliases: string[],
): { content: string; mentioned: boolean } {
  let mentioned = false;
  let text = content.replace(
    /nostr:(?:npub|nprofile)1[023456789ac-hj-np-z]+/gi,
    (mention) => {
      try {
        const decoded = nip19.decode(mention.slice("nostr:".length));
        const pubkey =
          decoded.type === "npub"
            ? decoded.data
            : decoded.type === "nprofile"
              ? decoded.data.pubkey
              : undefined;
        if (pubkey?.toLowerCase() === botPubkey.toLowerCase()) {
          mentioned = true;
          return " ";
        }
        return mention;
      } catch {
        return mention;
      }
    },
  );

  for (const rawAlias of aliases) {
    const alias = rawAlias.replace(/^@/, "").trim();
    if (!alias) continue;
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`(?:^|\\s)@${escaped}(?=\\s|[,.:!?]|$)`, "gi"), () => {
      mentioned = true;
      return " ";
    });
  }

  return { content: text.trim(), mentioned };
}

function parseCommandBody(content: string): ParsedBotCommand | undefined {
  const modelPath = content.trim().match(/^\/config\/model\s+([1-9]\d*)$/i);
  if (modelPath) {
    const index = Number(modelPath[1]);
    return Number.isSafeInteger(index) ? { kind: "config_model", index } : undefined;
  }
  const match = content.trim().match(/^\/([a-z][a-z0-9_-]*)(?:\s+(.*))?$/i);
  if (!match) return undefined;

  const name = match[1]!.toLowerCase();
  const args = (match[2] ?? "").trim();
  if (name === "config" && args) {
    const model = args.match(/^model\s+([1-9]\d*)$/i);
    if (model) {
      const index = Number(model[1]);
      if (Number.isSafeInteger(index)) return { kind: "config_model", index };
    }
    return { kind: "unknown", name: `config ${args}` };
  }
  if (args) return { kind: "unknown", name };
  const definition = BOT_COMMANDS.find((command) => command.name === name);
  if (!definition || definition.kind === "config_model") return { kind: "unknown", name };
  return { kind: definition.kind };
}

export function parsePublicBotCommand(
  content: string,
  botPubkey: string,
  aliases: string[] = [],
): ParsedBotCommand | undefined {
  const stripped = stripBotMention(content, botPubkey, aliases);
  if (!stripped.mentioned) return undefined;
  return parseCommandBody(stripped.content);
}

export function parsePrivateBotCommand(content: string): ParsedBotCommand | undefined {
  return parseCommandBody(content);
}

export interface UserRequestStats {
  replied: number;
  skipped: number;
  failed: number;
}

export function formatUserStats(stats: UserRequestStats, balance: string): string {
  return [
    `Balance: ${balance}`,
    "",
    "Your asknostr stats:",
    `• Answered: ${stats.replied}`,
    `• Skipped: ${stats.skipped}`,
    `• Failed: ${stats.failed}`,
  ].join("\n");
}

function formatPricingNotice(models: AvailableModel[]): string {
  const prices = models.map((model) => model.priceSats);
  const min = prices.length > 0 ? Math.min(...prices) : 0;
  const max = prices.length > 0 ? Math.max(...prices) : 0;
  if (max === 0) return "AI answers are currently free. Commands are free.";
  if (min === max) return `Each AI answer costs ${min} sats. Commands are free.`;
  return `AI answers cost ${min} to ${max} sats depending on the selected model. Commands are free.`;
}

export function formatCommandHelp(privateMessage: boolean, models: AvailableModel[]): string {
  const commands = privateMessage ? BOT_COMMANDS : BOT_COMMANDS.slice(0, 3);
  return [
    formatPricingNotice(models),
    "",
    "Available commands:",
    ...commands.map((command) => `/${command.name} — ${command.description}`),
  ].join("\n");
}

export function formatModels(models: AvailableModel[], selected?: AvailableModel): string {
  if (models.length === 0) return "The administrator has not enabled any models for selection yet.";
  return [
    "Available models:",
    ...models.map((model, i) =>
      `${i + 1}. ${model.label} — ${model.priceSats} sats${selected?.provider === model.provider && selected.model === model.model ? " — current" : ""}`,
    ),
    "Change your selection in a DM with /config/model N.",
  ].join("\n");
}

export function formatUnknownCommand(
  name: string,
  privateMessage: boolean,
  models: AvailableModel[],
): string {
  return [`Unknown command /${name}.`, formatCommandHelp(privateMessage, models)].join("\n");
}
