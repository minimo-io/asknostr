import { nip19 } from "nostr-tools";
import type { AvailableModel } from "../config.ts";

export type ParsedBotCommand =
  | { kind: "help" }
  | { kind: "stats" }
  | { kind: "transparency" }
  | { kind: "models" }
  | { kind: "config" }
  | { kind: "config_model"; index: number }
  | { kind: "balance" }
  | { kind: "unknown"; name: string };

export const BOT_COMMANDS = [
  {
    kind: "help",
    name: "help",
    description: "Muestra esta lista.",
  },
  {
    kind: "stats",
    name: "stats",
    description: "Tus solicitudes respondidas, omitidas y fallidas.",
  },
  {
    kind: "transparency",
    name: "transparency",
    description: "Zaps Nostr registrados; no es saldo de wallet.",
  },
  {
    kind: "models",
    name: "models",
    description: "Modelos habilitados para elegir.",
  },
  {
    kind: "config",
    name: "config",
    description: "Muestra tu modelo seleccionado.",
  },
  {
    kind: "config_model",
    name: "config/model N",
    description: "Cambia al modelo numerado.",
  },
  {
    kind: "balance",
    name: "balance",
    description: "Créditos disponibles en sats.",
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

export function formatUserStats(stats: UserRequestStats): string {
  return [
    "Tus estadísticas de asknostr:",
    `• Respuestas: ${stats.replied}`,
    `• Omitidas: ${stats.skipped}`,
    `• Fallidas: ${stats.failed}`,
  ].join("\n");
}

export function formatCommandHelp(privateMessage = true): string {
  const commands = privateMessage ? BOT_COMMANDS : BOT_COMMANDS.slice(0, 3);
  return [
    "Comandos disponibles:",
    ...commands.map((command) => `/${command.name} — ${command.description}`),
  ].join("\n");
}

export function formatModels(models: AvailableModel[], selected?: AvailableModel): string {
  if (models.length === 0) return "El administrador aún no ha habilitado modelos para selección.";
  return [
    "Modelos disponibles:",
    ...models.map((model, i) =>
      `${i + 1}. ${model.label} (${model.provider}/${model.model})${selected?.provider === model.provider && selected.model === model.model ? " — actual" : ""}`,
    ),
    "Cambia tu selección por DM con /config/model N.",
  ].join("\n");
}

export function formatUnknownCommand(name: string): string {
  const available = BOT_COMMANDS.map((command) => `/${command.name}`).join(", ");
  return `No reconozco /${name}. Comandos disponibles: ${available}.`;
}
