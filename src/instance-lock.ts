import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";

interface LockRecord {
  token: string;
  pid: number;
  host: string;
  startedAt: string;
}

/**
 * Prevents local and containerized bot processes from running against the same
 * SQLite file simultaneously. Put the lock beside the DB so a Docker bind mount
 * shares it with the host process.
 */
export class DatabaseInstanceLock {
  readonly lockPath?: string;
  private token?: string;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      this.lockPath = `${resolve(dbPath)}.instance.lock`;
    }
  }

  acquire(): void {
    if (!this.lockPath) return;

    mkdirSync(dirname(this.lockPath), { recursive: true });
    let fd: number;
    try {
      fd = openSync(this.lockPath, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let owner = "owner details unavailable";
      try {
        const record = JSON.parse(readFileSync(this.lockPath, "utf8")) as Partial<LockRecord>;
        if (record.pid && record.host) {
          owner = `pid ${record.pid} on ${record.host}, started ${record.startedAt ?? "unknown"}`;
        }
      } catch {
        // A partial/stale lock is still a reason to fail closed.
      }
      throw new Error(
        `Another asknostr instance may be using this SQLite database (${owner}). ` +
          `Stop the local/Docker bot before switching modes. If it is definitely stopped, ` +
          `inspect and remove the stale lock file: ${this.lockPath}`,
      );
    }

    const token = randomUUID();
    const record: LockRecord = {
      token,
      pid: process.pid,
      host: hostname(),
      startedAt: new Date().toISOString(),
    };
    try {
      writeFileSync(fd, JSON.stringify(record), "utf8");
      fsyncSync(fd);
      this.token = token;
    } catch (err) {
      unlinkSync(this.lockPath);
      throw err;
    } finally {
      closeSync(fd);
    }
  }

  release(): void {
    if (!this.lockPath || !this.token) return;
    try {
      const record = JSON.parse(readFileSync(this.lockPath, "utf8")) as Partial<LockRecord>;
      if (record.token === this.token) unlinkSync(this.lockPath);
    } catch {
      // Do not remove a lock we cannot prove belongs to this process.
    } finally {
      this.token = undefined;
    }
  }
}
