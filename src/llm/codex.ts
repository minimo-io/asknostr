import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../config.ts";
import { buildAgentProcessEnv } from "./process-env.ts";
import type {
  AgentGenerateRequest,
  AgentGenerateResponse,
  AgentHealthStatus,
  AgentProvider,
} from "./types.ts";

export class CodexProvider implements AgentProvider {
  readonly name = "codex";
  readonly model: string;
  private readonly cfg: AppConfig["agent"]["codex"];

  constructor(opts: { model: string; cfg: AppConfig["agent"]["codex"] }) {
    this.model = opts.model.trim();
    this.cfg = opts.cfg;
  }

  private resolveBin(): string | null {
    if (this.cfg.bin.includes("/") && existsSync(this.cfg.bin)) {
      return this.cfg.bin;
    }
    return Bun.which(this.cfg.bin);
  }

  async generate(req: AgentGenerateRequest): Promise<AgentGenerateResponse> {
    const binPath = this.resolveBin();
    if (!binPath) {
      throw new Error(`Codex binary "${this.cfg.bin}" not found. Set CODEX_BIN in .env.`);
    }

    const started = performance.now();
    const isolatedDir = mkdtempSync(join(tmpdir(), "asknostr-codex-"));
    const outputPath = join(isolatedDir, "last-message.txt");

    try {
      const args = [
        binPath,
        "exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "-C",
        isolatedDir,
        "-o",
        outputPath,
      ];

      if (this.model) {
        args.push("-m", this.model);
      }

      args.push("-");

      const combinedPrompt = `${req.systemPrompt}\n\n---\n\n${req.userPrompt}`;

      const proc = Bun.spawn(args, {
        cwd: isolatedDir,
        stdin: new Blob([combinedPrompt]),
        stdout: "pipe",
        stderr: "pipe",
        env: buildAgentProcessEnv(process.env),
      });

      const timer = setTimeout(() => {
        proc.kill();
      }, req.timeoutMs);

      const exitCode = await proc.exited.finally(() => clearTimeout(timer));
      if (exitCode !== 0) {
        const stderr = await new Response(proc.stderr).text().catch(() => "");
        throw new Error(`Codex exited with code ${exitCode}: ${stderr.slice(0, 300)}`);
      }

      const text = existsSync(outputPath) ? readFileSync(outputPath, "utf8").trim() : "";
      if (!text) {
        throw new Error("Codex returned an empty output message.");
      }

      return {
        text,
        provider: this.name,
        model: this.model || "codex-default",
        latencyMs: Math.round(performance.now() - started),
      };
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  }

  async healthCheck(): Promise<AgentHealthStatus> {
    const binPath = this.resolveBin();
    if (!binPath) {
      return {
        ok: false,
        provider: this.name,
        detail: `Codex binary "${this.cfg.bin}" not found. Install Codex CLI or set CODEX_BIN.`,
      };
    }
    return {
      ok: true,
      provider: this.name,
      detail: `Codex binary ready at ${binPath} (model: ${this.model || "default"}, sandbox: read-only)`,
    };
  }
}
