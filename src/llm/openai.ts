import type { AppConfig } from "../config.ts";
import type {
  AgentGenerateRequest,
  AgentGenerateResponse,
  AgentHealthStatus,
  AgentProvider,
} from "./types.ts";

interface OpenAiChatCompletionResponse {
  model?: string;
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
  error?: {
    message?: string;
  };
}

export class OpenAiCompatibleProvider implements AgentProvider {
  readonly name = "openai";
  readonly model: string;
  private readonly cfg: AppConfig["agent"]["openai"];

  constructor(opts: { model: string; cfg: AppConfig["agent"]["openai"] }) {
    this.model = opts.model || "gpt-4o-mini";
    this.cfg = opts.cfg;
  }

  async generate(req: AgentGenerateRequest): Promise<AgentGenerateResponse> {
    const started = performance.now();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.cfg.apiKey) {
      headers.Authorization = `Bearer ${this.cfg.apiKey}`;
    }

    const res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: this.model,
        temperature: this.cfg.temperature,
        messages: [
          { role: "system", content: req.systemPrompt },
          { role: "user", content: req.userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(req.timeoutMs),
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`OpenAI-compatible HTTP ${res.status}: ${rawText.slice(0, 300)}`);
    }

    const data = JSON.parse(rawText) as OpenAiChatCompletionResponse;
    if (data.error?.message) {
      throw new Error(`OpenAI-compatible error: ${data.error.message}`);
    }

    const text = data.choices?.[0]?.message?.content?.trim() ?? "";
    if (!text) {
      throw new Error("OpenAI-compatible endpoint returned an empty response.");
    }

    return {
      text,
      provider: this.name,
      model: data.model ?? this.model,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  async healthCheck(): Promise<AgentHealthStatus> {
    const isLocal =
      this.cfg.baseUrl.includes("localhost") || this.cfg.baseUrl.includes("127.0.0.1");
    if (!this.cfg.apiKey && !isLocal) {
      return {
        ok: false,
        provider: this.name,
        detail: `OPENAI_API_KEY is missing for ${this.cfg.baseUrl}`,
      };
    }
    return {
      ok: true,
      provider: this.name,
      detail: `Configured for ${this.cfg.baseUrl} (model: ${this.model})`,
    };
  }
}
