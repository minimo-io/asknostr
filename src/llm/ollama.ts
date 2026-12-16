import type { AppConfig } from "../config.ts";
import type {
  AgentGenerateRequest,
  AgentGenerateResponse,
  AgentHealthStatus,
  AgentProvider,
} from "./types.ts";

interface OllamaChatResponse {
  model?: string;
  message?: {
    role?: string;
    content?: string;
  };
  error?: string;
}

interface OllamaTagsResponse {
  models?: Array<{
    name: string;
  }>;
}

export class OllamaProvider implements AgentProvider {
  readonly name = "ollama";
  readonly model: string;
  private readonly cfg: AppConfig["agent"]["ollama"];

  constructor(opts: { model: string; cfg: AppConfig["agent"]["ollama"] }) {
    this.model = opts.model || "qwen3.5:4b";
    this.cfg = opts.cfg;
  }

  async generate(req: AgentGenerateRequest): Promise<AgentGenerateResponse> {
    const started = performance.now();
    const res = await fetch(`${this.cfg.baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.model,
        stream: false,
        options: {
          temperature: this.cfg.temperature,
        },
        messages: [
          { role: "system", content: req.systemPrompt },
          { role: "user", content: req.userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(req.timeoutMs),
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`Ollama HTTP ${res.status}: ${rawText.slice(0, 300)}`);
    }

    let data: OllamaChatResponse;
    try {
      data = JSON.parse(rawText) as OllamaChatResponse;
    } catch {
      throw new Error(`Ollama returned invalid JSON: ${rawText.slice(0, 200)}`);
    }

    if (data.error) {
      throw new Error(`Ollama error: ${data.error}`);
    }

    const text = data.message?.content?.trim() ?? "";
    if (!text) {
      throw new Error("Ollama returned an empty response.");
    }

    return {
      text,
      provider: this.name,
      model: data.model ?? this.model,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  async healthCheck(): Promise<AgentHealthStatus> {
    try {
      const res = await fetch(`${this.cfg.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        return {
          ok: false,
          provider: this.name,
          detail: `HTTP ${res.status} from ${this.cfg.baseUrl}/api/tags`,
        };
      }
      const data = (await res.json()) as OllamaTagsResponse;
      const models = (data.models ?? []).map((m) => m.name);
      const target = this.model;
      const hasModel = models.some(
        (m) => m === target || m.startsWith(`${target}:`) || `${m}:latest` === target,
      );
      if (!hasModel) {
        const available = models.length > 0 ? models.join(", ") : "none installed";
        return {
          ok: false,
          provider: this.name,
          detail: `Connected to ${this.cfg.baseUrl}, but model "${target}" is not pulled (installed: ${available}).`,
        };
      }
      return {
        ok: true,
        provider: this.name,
        detail: `Connected to ${this.cfg.baseUrl} (model "${target}" ready)`,
      };
    } catch (err) {
      return {
        ok: false,
        provider: this.name,
        detail: `Cannot reach Ollama at ${this.cfg.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
