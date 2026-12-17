import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AppConfig, OpencodeMode } from "../config.ts";
import { buildAgentProcessEnv } from "./process-env.ts";
import type {
  AgentGenerateRequest,
  AgentGenerateResponse,
  AgentHealthStatus,
  AgentProvider,
} from "./types.ts";

/**
 * Strict OpenCode V2 policy injected via OPENCODE_CONFIG_CONTENT for every run.
 * All tool actions are denied except the optional read-only websearch action.
 * The built-in plan agent is selected separately on the CLI; this second layer
 * prevents it or provider config from gaining write access to the host.
 */
export function buildOpencodeIsolatedConfig(
  allowWeb: boolean,
  options: { ollamaBaseUrl?: string; instructions?: string[] } = {},
): Record<string, unknown> {
  const denyAll = [{ action: "*", resource: "*", effect: "deny" }];
  const permissions = allowWeb
    ? [...denyAll, { action: "websearch", resource: "*", effect: "allow" }]
    : denyAll;
  const config: Record<string, unknown> = {
    mcp: {},
    default_agent: "plan",
    permissions,
    agents: {
      plan: {
        permissions,
      },
    },
    websearch: allowWeb ? { provider: "tinyfish" } : false,
  };
  const instructions = (options.instructions ?? []).map((path) => path.trim()).filter(Boolean);
  if (instructions.length > 0) {
    config.instructions = instructions;
  }
  const ollamaBaseUrl = options.ollamaBaseUrl?.trim().replace(/\/+$/, "");
  if (ollamaBaseUrl) {
    // OpenCode's explicit Ollama provider expects the OpenAI-compatible /v1 base URL.
    const opencodeOllamaUrl = /\/v1$/.test(ollamaBaseUrl)
      ? ollamaBaseUrl
      : `${ollamaBaseUrl}/v1`;
    config.providers = {
      ollama: {
        settings: {
          baseURL: opencodeOllamaUrl,
        },
      },
    };
  }
  return config;
}

/** Extracts the concatenated assistant text from `opencode run --format json` JSONL output. */
export function parseOpencodeJsonOutput(stdout: string): string {
  const texts: string[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const evt = JSON.parse(trimmed) as {
        type?: string;
        part?: { type?: string; text?: string; ignored?: boolean };
      };
      if (evt.type === "text" && evt.part?.type === "text" && !evt.part.ignored) {
        const t = evt.part.text?.trim();
        if (t) texts.push(t);
      }
    } catch {
      // Ignore non-JSON log lines
    }
  }
  return texts.join("\n\n").trim();
}

interface OpenAiCompatibleChatResponse {
  model?: string;
  choices?: Array<{ message?: { content?: string } }>;
  error?: { message?: string };
}

export class OpencodeProvider implements AgentProvider {
  readonly name = "opencode";
  readonly model: string;
  private readonly cfg: AppConfig["agent"]["opencode"];
  private readonly allowWeb: boolean;
  private readonly ollamaBaseUrl?: string;
  private readonly instructions?: string[];
  constructor(opts: {
    model: string;
    allowWeb: boolean;
    cfg: AppConfig["agent"]["opencode"];
    ollamaBaseUrl?: string;
    instructions?: string[];
  }) {
    this.model = opts.model || "opencode/big-pickle";
    this.cfg = opts.cfg;
    this.allowWeb = opts.allowWeb;
    this.ollamaBaseUrl = opts.ollamaBaseUrl;
    this.instructions = opts.instructions;
  }

  resolveMode(): Exclude<OpencodeMode, "auto"> {
    if (this.cfg.mode !== "auto") return this.cfg.mode;
    if (this.cfg.apiKey) return "zen";
    if (this.cfg.serverUrl) return "server";
    return "cli";
  }

  private resolveBinary(): string | null {
    if (this.cfg.bin.includes("/") && existsSync(this.cfg.bin)) return this.cfg.bin;
    return Bun.which(this.cfg.bin);
  }

  async generate(req: AgentGenerateRequest): Promise<AgentGenerateResponse> {
    const mode = this.resolveMode();
    if (mode === "zen") return this.generateViaZen(req);
    if (mode === "server") {
      throw new Error(
        "OpenCode server mode is disabled for untrusted Nostr prompts because strict plan permissions cannot be guaranteed on a remote server; use CLI or Zen mode.",
      );
    }
    return this.generateViaRun(req, "opencode:cli");
  }

  private async generateViaRun(
    req: AgentGenerateRequest,
    label: string,
  ): Promise<AgentGenerateResponse> {
    const binPath = this.resolveBinary();
    if (!binPath) {
      throw new Error(
        `OpenCode binary "${this.cfg.bin}" not found. Set OPENCODE_BIN, OPENCODE_API_KEY, or OPENCODE_SERVER_URL.`,
      );
    }

    const started = performance.now();
    const workDir = mkdtempSync(join(tmpdir(), "asknostr-oc-"));
    const args = [
      binPath,
      "--standalone",
      "run",
      "--format",
      "json",
      "--archived",
      "--title",
      "asknostr",
    ];

    args.push("--agent", "plan");
    if (this.model) args.push("-m", this.model);

    // `opencode run` has no dedicated system flag: the persona is prepended to the message.
    args.push(`${req.systemPrompt}\n\n---\n\n${req.userPrompt}`);

    const env: Record<string, string | undefined> = {
      ...buildAgentProcessEnv(process.env),
      PATH: `${dirname(binPath)}:${process.env.PATH ?? ""}`,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(
        buildOpencodeIsolatedConfig(this.allowWeb, {
          // Keep the configured read-only web search tool, with all other tools denied.
          ollamaBaseUrl: this.ollamaBaseUrl,
          instructions: this.instructions,
        }),
      ),
    };
    if (this.cfg.serverPassword) env.OPENCODE_SERVER_PASSWORD = this.cfg.serverPassword;

    const proc = Bun.spawn(args, { cwd: workDir, stdout: "pipe", stderr: "pipe", env });
    const timer = setTimeout(() => proc.kill(), req.timeoutMs);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) {
        throw new Error(`opencode run exited with code ${exitCode}: ${stderr.slice(0, 300)}`);
      }
      const text = parseOpencodeJsonOutput(stdout);
      if (!text) {
        throw new Error(`opencode run returned no text. stderr: ${stderr.slice(0, 200)}`);
      }
      return {
        text,
        provider: label,
        model: this.model,
        latencyMs: Math.round(performance.now() - started),
      };
    } finally {
      clearTimeout(timer);
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  private async generateViaZen(req: AgentGenerateRequest): Promise<AgentGenerateResponse> {
    if (!this.cfg.apiKey) throw new Error("OPENCODE_API_KEY is required when OPENCODE_MODE=zen.");
    const started = performance.now();
    const zenModel = this.model.startsWith("opencode/")
      ? this.model.slice("opencode/".length)
      : this.model;

    const res = await fetch(`${this.cfg.zenBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: zenModel,
        messages: [
          { role: "system", content: req.systemPrompt },
          { role: "user", content: req.userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(req.timeoutMs),
    });

    const rawText = await res.text();
    if (!res.ok) throw new Error(`OpenCode Zen HTTP ${res.status}: ${rawText.slice(0, 300)}`);

    const data = JSON.parse(rawText) as OpenAiCompatibleChatResponse;
    if (data.error?.message) throw new Error(`OpenCode Zen error: ${data.error.message}`);

    const text = data.choices?.[0]?.message?.content?.trim() ?? "";
    if (!text) throw new Error("OpenCode Zen returned an empty response.");

    return {
      text,
      provider: "opencode:zen",
      model: data.model ?? this.model,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  async healthCheck(): Promise<AgentHealthStatus> {
    const mode = this.resolveMode();
    if (mode === "server") {
      return {
        ok: false,
        provider: "opencode:server",
        detail: "Remote OpenCode servers are disabled because their strict tool policy cannot be enforced here.",
      };
    }
    if (mode === "zen") {
      return this.cfg.apiKey
        ? {
            ok: true,
            provider: "opencode:zen",
            detail: `Configured for OpenCode Zen (${this.cfg.zenBaseUrl}, model: ${this.model})`,
          }
        : { ok: false, provider: "opencode:zen", detail: "OPENCODE_API_KEY is missing." };
    }

    const binPath = this.resolveBinary();
    if (!binPath) {
      return {
        ok: false,
        provider: "opencode:cli",
        detail: `Binary "${this.cfg.bin}" not found. Set OPENCODE_BIN, OPENCODE_API_KEY, or OPENCODE_SERVER_URL.`,
      };
    }
    return {
      ok: true,
      provider: `opencode:${mode}`,
      detail: `OpenCode ready at ${binPath} (model: ${this.model}, agent: plan, tools: ${this.allowWeb ? "websearch only" : "denied"})`,
    };
  }
}
