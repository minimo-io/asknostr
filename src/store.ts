import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { nip19 } from "nostr-tools";
import type { UserRequestStats } from "./nostr/commands.ts";
import type { VerifiedZapReceipt, ZapTransparencyStats } from "./nostr/zaps.ts";

export type RequestStatus = "processing" | "replied" | "skipped" | "failed";
export type LedgerEntryKind = "zap_topup" | "query_charge" | "promo_grant" | "admin_adjust";

export interface StoreStats {
  totalUsers: number;
  repliedRequests: number;
  skippedRequests: number;
  failedRequests: number;
  avgLatencyMs: number | null;
  lastEventTimestamp: number | null;
}

export interface StartupBackup {
  path: string | null;
  retained: number;
}

function assertIntegrity(db: Database, label: string): void {
  try {
    const rows = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
    if (rows.length === 1 && rows[0]?.integrity_check === "ok") return;
    throw new Error(
      `SQLite integrity check failed for ${label}: ${rows.map((row) => row.integrity_check).join("; ") || "no result"}`,
    );
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("SQLite integrity check failed")) throw err;
    throw new Error(
      `SQLite integrity check failed for ${label}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Validate the existing database and snapshot it using SQLite's online VACUUM
 * INTO mechanism. The caller must hold the per-database instance lock. The
 * final backup name is only published after SQLite and a read-only reopen both
 * report a clean integrity check.
 */
export function createStartupBackup(
  db: Database,
  dbPath: string,
  options: { retentionCount?: number; now?: Date } = {},
): StartupBackup {
  if (dbPath === ":memory:") {
    assertIntegrity(db, "in-memory database");
    return { path: null, retained: 0 };
  }

  const absoluteDbPath = resolve(dbPath);
  assertIntegrity(db, absoluteDbPath);
  if (!existsSync(absoluteDbPath)) return { path: null, retained: 0 };

  const retentionCount = Math.max(1, Math.floor(options.retentionCount ?? 14));
  const backupDir = join(dirname(absoluteDbPath), "backups");
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  chmodSync(backupDir, 0o700);

  const timestamp = (options.now ?? new Date()).toISOString().replace(/[-:.]/g, "");
  const suffix = crypto.randomUUID().slice(0, 8);
  const filename = `${basename(absoluteDbPath, ".db")}-${timestamp}-${suffix}.sqlite`;
  const finalPath = join(backupDir, filename);
  const tempPath = join(backupDir, `.${filename}.${crypto.randomUUID()}.tmp`);
  const quoteSql = (value: string) => value.replaceAll("'", "''");

  try {
    db.exec(`VACUUM main INTO '${quoteSql(tempPath)}'`);
    chmodSync(tempPath, 0o600);
    const snapshot = new Database(tempPath, { readonly: true, create: false });
    try {
      assertIntegrity(snapshot, tempPath);
    } finally {
      snapshot.close();
    }
    renameSync(tempPath, finalPath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw new Error(
      `Could not create a verified SQLite startup backup for ${absoluteDbPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const escapedBase = basename(absoluteDbPath, ".db").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const backupNamePattern = new RegExp(`^${escapedBase}-\\d{8}T\\d{9}Z-[0-9a-f-]{8}\\.sqlite$`);
  const candidates = readdirSync(backupDir)
    .filter((name) => backupNamePattern.test(name))
    .sort()
    .reverse();
  for (const oldName of candidates.slice(retentionCount)) {
    rmSync(join(backupDir, oldName), { force: true });
  }

  return { path: finalPath, retained: Math.min(candidates.length, retentionCount) };
}

export class BotStore {
  private readonly db: Database;
  readonly startupBackup: StartupBackup | null;

  constructor(dbPath: string, options: { startupBackup?: boolean; backupRetentionCount?: number } = {}) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    try {
      this.startupBackup = options.startupBackup
        ? createStartupBackup(this.db, dbPath, { retentionCount: options.backupRetentionCount })
        : null;
      this.migrate();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        pubkey TEXT PRIMARY KEY,
        npub TEXT NOT NULL,
        preferred_provider TEXT,
        preferred_model TEXT,
        balance_sats INTEGER NOT NULL DEFAULT 0,
        total_zapped_sats INTEGER NOT NULL DEFAULT 0,
        total_spent_sats INTEGER NOT NULL DEFAULT 0,
        queries_count INTEGER NOT NULL DEFAULT 0,
        is_blocked INTEGER NOT NULL DEFAULT 0,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS credit_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pubkey TEXT NOT NULL,
        delta_sats INTEGER NOT NULL,
        kind TEXT NOT NULL,
        ref_event_id TEXT UNIQUE,
        note TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS zap_receipts (
        event_id TEXT PRIMARY KEY,
        sender_pubkey TEXT NOT NULL,
        recipient_pubkey TEXT NOT NULL,
        provider_pubkey TEXT NOT NULL,
        amount_msats INTEGER NOT NULL CHECK (amount_msats > 0),
        received_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_zap_receipts_received_at
        ON zap_receipts (received_at);

      CREATE TABLE IF NOT EXISTS requests (
        event_id TEXT PRIMARY KEY,
        pubkey TEXT NOT NULL,
        root_id TEXT NOT NULL,
        parent_id TEXT,
        status TEXT NOT NULL,
        reason TEXT,
        provider TEXT,
        model TEXT,
        cost_sats INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER,
        reply_event_id TEXT,
        event_created_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_requests_root_status
        ON requests (root_id, status);

      CREATE INDEX IF NOT EXISTS idx_requests_pubkey_time
        ON requests (pubkey, status, created_at);

      CREATE INDEX IF NOT EXISTS idx_requests_event_time
        ON requests (event_created_at);
    `);
    const userColumns = this.db.query<{ name: string }, []>("PRAGMA table_info(users)").all();
    if (!userColumns.some((column) => column.name === "preferred_provider")) {
      this.db.exec("ALTER TABLE users ADD COLUMN preferred_provider TEXT");
    }
    if (!userColumns.some((column) => column.name === "preferred_model")) {
      this.db.exec("ALTER TABLE users ADD COLUMN preferred_model TEXT");
    }
  }

  upsertUser(pubkey: string, nowSec = Math.floor(Date.now() / 1000)): void {
    const normalized = pubkey.toLowerCase();
    let npub = normalized;
    try {
      npub = nip19.npubEncode(normalized);
    } catch {
      // Keep raw string in unit tests that use synthetic non-64-hex pubkeys
    }
    this.db
      .query(
        `INSERT INTO users (pubkey, npub, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(pubkey) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
      )
      .run(normalized, npub, nowSec, nowSec);
  }

  creditZapTopup(opts: {
    pubkey: string;
    sats: number;
    zapReceiptId: string;
    note?: string;
    nowSec?: number;
  }): boolean {
    const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
    const pk = opts.pubkey.toLowerCase();

    const tx = this.db.transaction(() => {
      this.upsertUser(pk, nowSec);
      const inserted = this.db
        .query(
          `INSERT OR IGNORE INTO credit_ledger (pubkey, delta_sats, kind, ref_event_id, note, created_at)
           VALUES (?, ?, 'zap_topup', ?, ?, ?)`,
        )
        .run(pk, opts.sats, opts.zapReceiptId, opts.note ?? null, nowSec);

      if (inserted.changes === 0) {
        return false;
      }

      this.db
        .query(
          `UPDATE users
           SET balance_sats = balance_sats + ?,
               total_zapped_sats = total_zapped_sats + ?,
               last_seen_at = ?
           WHERE pubkey = ?`,
        )
        .run(opts.sats, opts.sats, nowSec, pk);

      return true;
    });

    return tx();
  }

  getUserBalanceSats(pubkey: string): number {
    const row = this.db
      .query<{ balance_sats: number }, [string]>(
        "SELECT balance_sats FROM users WHERE pubkey = ? LIMIT 1",
      )
      .get(pubkey.toLowerCase());
    return row?.balance_sats ?? 0;
  }

  getUserModel(pubkey: string): { provider: string; model: string } | undefined {
    const row = this.db.query<{ preferred_provider: string | null; preferred_model: string | null }, [string]>(
      "SELECT preferred_provider, preferred_model FROM users WHERE pubkey = ?",
    ).get(pubkey.toLowerCase());
    return row?.preferred_provider && row.preferred_model
      ? { provider: row.preferred_provider, model: row.preferred_model }
      : undefined;
  }

  setUserModel(pubkey: string, provider: string, model: string, nowSec = Math.floor(Date.now() / 1000)): void {
    this.upsertUser(pubkey, nowSec);
    this.db.query("UPDATE users SET preferred_provider = ?, preferred_model = ?, last_seen_at = ? WHERE pubkey = ?")
      .run(provider, model, nowSec, pubkey.toLowerCase());
  }

  debitForRequest(pubkey: string, eventId: string, sats: number, nowSec = Math.floor(Date.now() / 1000)): boolean {
    if (!Number.isSafeInteger(sats) || sats <= 0) throw new Error("Debit must be positive whole sats.");
    const tx = this.db.transaction(() => {
      this.upsertUser(pubkey, nowSec);
      const balance = this.getUserBalanceSats(pubkey);
      if (balance < sats) return false;
      const inserted = this.db.query(
        `INSERT OR IGNORE INTO credit_ledger (pubkey, delta_sats, kind, ref_event_id, created_at)
         VALUES (?, ?, 'query_charge', ?, ?)`,
      ).run(pubkey.toLowerCase(), -sats, `charge:${eventId}`, nowSec);
      if (!inserted.changes) return false;
      this.db.query("UPDATE users SET balance_sats = balance_sats - ?, total_spent_sats = total_spent_sats + ? WHERE pubkey = ?")
        .run(sats, sats, pubkey.toLowerCase());
      return true;
    });
    return tx();
  }

  refundRequest(pubkey: string, eventId: string, sats: number, nowSec = Math.floor(Date.now() / 1000)): boolean {
    const tx = this.db.transaction(() => {
      const inserted = this.db.query(
        `INSERT OR IGNORE INTO credit_ledger (pubkey, delta_sats, kind, ref_event_id, created_at)
         VALUES (?, ?, 'admin_adjust', ?, ?)`,
      ).run(pubkey.toLowerCase(), sats, `refund:${eventId}`, nowSec);
      if (!inserted.changes) return false;
      this.upsertUser(pubkey, nowSec);
      this.db.query("UPDATE users SET balance_sats = balance_sats + ?, total_spent_sats = MAX(0, total_spent_sats - ?) WHERE pubkey = ?")
        .run(sats, sats, pubkey.toLowerCase());
      return true;
    });
    return tx();
  }

  recordVerifiedZapReceipt(receipt: VerifiedZapReceipt): boolean {
    if (!Number.isSafeInteger(receipt.amountMsats) || receipt.amountMsats <= 0) {
      throw new Error("Verified Zap receipt amount must be a positive safe integer in millisats.");
    }
    const tx = this.db.transaction(() => {
      const result = this.db.query(
        `INSERT OR IGNORE INTO zap_receipts (
           event_id, sender_pubkey, recipient_pubkey, provider_pubkey, amount_msats, received_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receipt.eventId,
        receipt.senderPubkey.toLowerCase(),
        receipt.recipientPubkey.toLowerCase(),
        receipt.receiptPubkey.toLowerCase(),
        receipt.amountMsats,
        receipt.createdAt,
      );
      if (!result.changes) return false;
      if (receipt.amountMsats % 1000 === 0) {
        this.creditZapTopup({
          pubkey: receipt.senderPubkey,
          sats: receipt.amountMsats / 1000,
          zapReceiptId: receipt.eventId,
          nowSec: receipt.createdAt,
        });
      }
      return true;
    });
    return tx();
  }

  getZapTransparencyStats(): ZapTransparencyStats {
    const row = this.db
      .query<
        { receipt_count: number; total_msats: number | null; latest_receipt_at: number | null },
        []
      >(
        `SELECT COUNT(*) AS receipt_count,
                SUM(amount_msats) AS total_msats,
                MAX(received_at) AS latest_receipt_at
         FROM zap_receipts`,
      )
      .get();
    return {
      receiptCount: row?.receipt_count ?? 0,
      totalMsats: row?.total_msats ?? 0,
      latestReceiptAt: row?.latest_receipt_at ?? null,
    };
  }

  getLastZapReceiptTimestamp(): number | null {
    const row = this.db
      .query<{ max_ts: number | null }, []>("SELECT MAX(received_at) AS max_ts FROM zap_receipts")
      .get();
    return row?.max_ts ?? null;
  }

  hasProcessed(eventId: string): boolean {
    const row = this.db
      .query<{ event_id: string }, [string]>(
        "SELECT event_id FROM requests WHERE event_id = ? LIMIT 1",
      )
      .get(eventId);
    return row !== null;
  }

  /**
   * Atomically claims an incoming Nostr event ID so duplicate deliveries from multiple relays
   * never trigger duplicate agent calls.
   */
  tryClaimEvent(
    eventId: string,
    pubkey: string,
    rootId: string,
    nowSec = Math.floor(Date.now() / 1000),
    opts?: { parentId?: string; eventCreatedAt?: number },
  ): boolean {
    const pk = pubkey.toLowerCase();
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO requests (
           event_id, pubkey, root_id, parent_id, status, event_created_at, created_at
         ) VALUES (?, ?, ?, ?, 'processing', ?, ?)`,
      )
      .run(eventId, pk, rootId, opts?.parentId ?? null, opts?.eventCreatedAt ?? nowSec, nowSec);
    return res.changes > 0;
  }

  markReplied(
    eventId: string,
    replyEventId: string,
    meta?: {
      pubkey?: string;
      provider?: string;
      model?: string;
      latencyMs?: number;
      costSats?: number;
      nowSec?: number;
    },
  ): void {
    const nowSec = meta?.nowSec ?? Math.floor(Date.now() / 1000);
    const costSats = meta?.costSats ?? 0;

    const tx = this.db.transaction(() => {
      this.db
        .query(
          `UPDATE requests
           SET status = 'replied',
               reply_event_id = ?,
               provider = ?,
               model = ?,
               latency_ms = ?,
               cost_sats = ?
           WHERE event_id = ?`,
        )
        .run(
          replyEventId,
          meta?.provider ?? null,
          meta?.model ?? null,
          meta?.latencyMs ?? null,
          costSats,
          eventId,
        );

      const reqRow = this.db
        .query<{ pubkey: string }, [string]>("SELECT pubkey FROM requests WHERE event_id = ?")
        .get(eventId);
      const pk = (meta?.pubkey ?? reqRow?.pubkey)?.toLowerCase();
      if (pk) {
        this.upsertUser(pk, nowSec);
        this.db
          .query(
          `UPDATE users
           SET queries_count = queries_count + 1,
               last_seen_at = ?
            WHERE pubkey = ?`,
        )
          .run(nowSec, pk);
      }
    });

    tx();
  }

  markSkipped(eventId: string, reason: string): void {
    this.db
      .query(
        `UPDATE requests
         SET status = 'skipped', reason = ?
         WHERE event_id = ?`,
      )
      .run(reason, eventId);
  }

  markFailed(eventId: string, reason: string): void {
    this.db
      .query(
        `UPDATE requests
         SET status = 'failed', reason = ?
         WHERE event_id = ?`,
      )
      .run(reason.slice(0, 500), eventId);
  }

  countBotRepliesInThread(rootId: string): number {
    const row = this.db
      .query<{ cnt: number }, [string]>(
        `SELECT COUNT(*) AS cnt
         FROM requests
         WHERE root_id = ? AND status = 'replied'`,
      )
      .get(rootId);
    return row?.cnt ?? 0;
  }

  countRecentRepliesForPubkey(pubkey: string, sinceSec: number): number {
    const row = this.db
      .query<{ cnt: number }, [string, number]>(
        `SELECT COUNT(*) AS cnt
         FROM requests
         WHERE pubkey = ?
           AND status IN ('processing', 'replied')
           AND created_at >= ?`,
      )
      .get(pubkey.toLowerCase(), sinceSec);
    return row?.cnt ?? 0;
  }

  getLastSeenEventTimestamp(): number | null {
    const row = this.db
      .query<{ max_ts: number | null }, []>(
        "SELECT MAX(event_created_at) AS max_ts FROM requests",
      )
      .get();
    return row?.max_ts ?? null;
  }

  getStats(): StoreStats {
    const usersRow = this.db
      .query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM users")
      .get();
    const repliedRow = this.db
      .query<{ cnt: number; avg_lat: number | null }, []>(
        "SELECT COUNT(*) AS cnt, AVG(latency_ms) AS avg_lat FROM requests WHERE status = 'replied'",
      )
      .get();
    const skippedRow = this.db
      .query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM requests WHERE status = 'skipped'")
      .get();
    const failedRow = this.db
      .query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM requests WHERE status = 'failed'")
      .get();

    return {
      totalUsers: usersRow?.cnt ?? 0,
      repliedRequests: repliedRow?.cnt ?? 0,
      skippedRequests: skippedRow?.cnt ?? 0,
      failedRequests: failedRow?.cnt ?? 0,
      avgLatencyMs:
        repliedRow?.avg_lat !== null && repliedRow?.avg_lat !== undefined
          ? Math.round(repliedRow.avg_lat)
          : null,
      lastEventTimestamp: this.getLastSeenEventTimestamp(),
    };
  }

  getUserRequestStats(pubkey: string): UserRequestStats {
    const row = this.db
      .query<{ replied: number; skipped: number; failed: number }, [string]>(
        `SELECT
           SUM(CASE WHEN status = 'replied' THEN 1 ELSE 0 END) AS replied,
           SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM requests
         WHERE pubkey = ?`,
      )
      .get(pubkey.toLowerCase());

    return {
      replied: row?.replied ?? 0,
      skipped: row?.skipped ?? 0,
      failed: row?.failed ?? 0,
    };
  }

  close(): void {
    this.db.close();
  }
}
