import { openDb } from './db.ts';
import Database from 'better-sqlite3';
import { migrateTargets } from './targetSchema.ts';

export interface GroupCount {
  group_jid: string;
  c: number;
}

/**
 * Persistent record of already-synced WhatsApp messages, keyed by a stable
 * `${groupJid}:${messageId}`. Makes both backfill and live sync idempotent
 * across restarts.
 */
export class DedupStore {
  private readonly db: Database.Database;

  constructor(pathOrDb: string | Database.Database) {
    this.db = typeof pathOrDb === 'string' ? openDb(pathOrDb) : pathOrDb;
    migrateTargets(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS synced (
        target_id       TEXT NOT NULL DEFAULT 'default',
        source          TEXT NOT NULL DEFAULT 'whatsapp',
        message_id      TEXT NOT NULL,
        group_jid       TEXT NOT NULL,
        immich_asset_id TEXT,
        status          TEXT NOT NULL,
        created_at      INTEGER NOT NULL,
        PRIMARY KEY(target_id, source, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_synced_message ON synced(source, message_id);
    `);
    // Additive, idempotent migration. `created_at` records when a row was
    // *synced*; gap detection needs when the message was *sent*, and the two
    // diverge sharply for zip-imported and backfilled rows. Pre-existing rows
    // stay NULL and fall back to created_at at query time (see gapDetect.ts).
    // PRAGMA-then-ALTER rather than a caught "duplicate column" error: this
    // runs on every boot, and swallowing SqliteError here would also swallow
    // a genuinely broken schema.
    const columns = this.db.prepare('PRAGMA table_info(synced)').all() as { name: string }[];
    if (!columns.some((c) => c.name === 'captured_at')) {
      this.db.exec('ALTER TABLE synced ADD COLUMN captured_at INTEGER');
    }
  }

  /** Live history must not recapture an existing WhatsApp message under a new owner. */
  hasAnyTarget(messageId: string): boolean {
    return this.db.prepare("SELECT 1 FROM synced WHERE message_id = ? AND source = 'whatsapp' LIMIT 1").get(messageId) !== undefined;
  }

  has(messageId: string, targetId = 'default'): boolean {
    return this.db.prepare("SELECT 1 FROM synced WHERE message_id = ? AND target_id = ? AND source = 'whatsapp'").get(messageId, targetId) !== undefined;
  }

  /**
   * `capturedAt` is the WhatsApp send time. Optional because the column is
   * nullable for rows written before the migration; pass it whenever it is
   * known, or gap detection falls back to the (later, less accurate) sync time.
   */
  markDone(
    messageId: string,
    groupJid: string,
    immichAssetId: string,
    status: string,
    capturedAt?: number,
    targetId = 'default',
  ): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO synced
           (message_id, group_jid, immich_asset_id, status, created_at, captured_at, target_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(messageId, groupJid, immichAssetId, status, Date.now(), capturedAt ?? null, targetId);
  }

  countByTarget(): { target_id: string; c: number }[] {
    return this.db.prepare('SELECT target_id, COUNT(*) AS c FROM synced GROUP BY target_id').all() as { target_id: string; c: number }[];
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM synced').get() as { c: number }).c;
  }

  countByGroup(): GroupCount[] {
    return this.db
      .prepare('SELECT group_jid, COUNT(*) AS c FROM synced GROUP BY group_jid ORDER BY c DESC')
      .all() as GroupCount[];
  }

  /**
   * Newest known message per group (by created_at), used to seed the backfill
   * cursor when WhatsApp's on-connect history sync is unavailable. Returns the
   * raw WhatsApp message id (the part after the `jid:` prefix). Ties return any
   * one of the messages with that newest timestamp.
   */
  newestByGroup(): { group_jid: string; raw_id: string; created_at: number }[] {
    // A single built-in MAX() selects bare columns from a row with that maximum:
    // https://sqlite.org/lang_select.html#bareagg. Group once instead of rescanning
    // the table for every synced row, which blocks reconnects on large histories.
    const rows = this.db
      .prepare(
        `SELECT group_jid, message_id, MAX(created_at) AS created_at FROM synced
         WHERE group_jid LIKE '%@g.us'
         GROUP BY group_jid`,
      )
      .all() as { group_jid: string; message_id: string; created_at: number }[];
    return rows.map((r) => ({
      group_jid: r.group_jid,
      raw_id: r.message_id.slice(r.group_jid.length + 1),
      created_at: r.created_at,
    }));
  }

  lastSyncedAt(): number | null {
    const row = this.db.prepare('SELECT MAX(created_at) AS m FROM synced').get() as { m: number | null };
    return row.m ?? null;
  }

  close(): void {
    this.db.close();
  }
}
