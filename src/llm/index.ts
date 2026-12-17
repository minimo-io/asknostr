import type { AgentProviderName, AppConfig } from "../config.ts";
import { logger } from "../logger.ts";
import { CodexProvider } from "./codex.ts";
import { OllamaProvider } from "./ollama.ts";
import { OpenAiCompatibleProvider } from "./openai.ts";
import { OpencodeProvider } from "./opencode.ts";
import type { AgentGenerateResponse, AgentHealthStatus, AgentProvider } from "./types.ts";

export function sanitizeReplyForNostr(raw: string, maxChars: number): string {
  // Strip <think>...</think> reasoning blocks emitted by reasoning models
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

  // Strip wrapping triple-backticks if the model wrapped its entire social reply in a markdown fence
  if (cleaned.startsWith("```") && cleaned.endsWith("```") && cleaned.split("```").length === 3) {
    cleaned = cleaned
      .replace(/^```[a-zA-Z0-9_-]*\n?/, "")
      .replace(/\n?```$/, "")
      .trim();
  }

  if (cleaned.length <= maxChars) {
    return cleaned;
  }

  const slice = cleaned.slice(0, maxChars - 1);
  const lastBoundary = Math.max(
    slice.lastIndexOf("\n\n"),
    slice.lastIndexOf(". "),
    slice.lastIndexOf("? "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf(" "),
  );

  const cutoff = lastBoundary > maxChars * 0.65 ? slice.slice(0, lastBoundary).trimEnd() : slice;
  return `${cutoff}…`;
}

export class AgentRouter {
  private readonly primary: AgentProvider;
  private readonly fallback?: AgentProvider;
  private readonly cfg: AppConfig["agent"];

  constructor(
    cfg: AppConfig["agent"],
    overrides?: { primary?: AgentProvider; fallback?: AgentProvider },
  ) {
    this.cfg = cfg;
    this.primary = overrides?.primary ?? this.instantiate(cfg.provider, cfg.model);
    this.fallback =
      overrides?.fallback ??
      (cfg.fallbackProvider
        ? this.instantiate(cfg.fallbackProvider, cfg.fallbackModel ?? "")
        : undefined);
  }

  private instantiate(name: AgentProviderName, model: string): AgentProvider {
    switch (name) {
      case "opencode":
        return new OpencodeProvider({
          model,
          allowWeb: this.cfg.allowWeb,
          cfg: this.cfg.opencode,
          ollamaBaseUrl: this.cfg.ollama.baseUrl,
          instructions: this.cfg.opencode.instructions,
        });
      case "ollama":
        return new OllamaProvider({
          model,
          cfg: this.cfg.ollama,
        });
      case "codex":
        return new CodexProvider({
          model,
          cfg: this.cfg.codex,
        });
      case "openai":
        return new OpenAiCompatibleProvider({
          model,
          cfg: this.cfg.openai,
        });
    }
  }

  async answer(
    userPrompt: string,
    modelOverride?: { provider: AgentProviderName; model: string },
  ): Promise<AgentGenerateResponse> {
    const req = {
      systemPrompt: this.cfg.systemPrompt,
      userPrompt,
      timeoutMs: this.cfg.timeoutMs,
    };

    try {
      const selected = modelOverride
        ? this.instantiate(modelOverride.provider, modelOverride.model)
        : this.primary;
      try {
        const res = await selected.generate(req);
        return {
          ...res,
          text: sanitizeReplyForNostr(res.text, this.cfg.maxReplyChars),
        };
      } finally {
        if (modelOverride) await selected.close?.();
      }
    } catch (primaryErr) {
      if (modelOverride || !this.fallback) {
        throw primaryErr;
      }
      logger.warn("Primary agent provider failed; trying fallback", {
        primary: this.primary.name,
        fallback: this.fallback.name,
        error: primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
      });
      const res = await this.fallback.generate(req);
      return {
        ...res,
        text: sanitizeReplyForNostr(res.text, this.cfg.maxReplyChars),
      };
    }
  }

  async healthCheck(): Promise<AgentHealthStatus[]> {
    const checks = [await this.primary.healthCheck()];
    if (this.fallback) {
      checks.push(await this.fallback.healthCheck());
    }
    return checks;
  }

  async close(): Promise<void> {
    await this.primary.close?.();
    await this.fallback?.close?.();
  }
}
