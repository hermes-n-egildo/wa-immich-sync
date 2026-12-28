import type Database from 'better-sqlite3';

export interface CaptureDestination { targetId: string; albumName: string | null }

/** First destination of a WhatsApp submission, retained even if its media is lost. */
export class CaptureStore {
  constructor(private readonly db: Database.Database) {
    db.transaction(() => {
      const firstReceipts = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wa_capture_destinations'").get();
      db.exec(`CREATE TABLE IF NOT EXISTS wa_capture_destinations (
        message_id TEXT PRIMARY KEY, target_id TEXT NOT NULL, album_name TEXT
      )`);
      if (firstReceipts) {
        // Older live captures have an owner; imported content has no WhatsApp ID.
        db.exec(`INSERT OR IGNORE INTO wa_capture_destinations
          SELECT message_id, target_id, album_name FROM outbox
          WHERE group_jid LIKE '%@g.us' ORDER BY created_at, target_id`);
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='synced'").get()) {
          db.exec(`INSERT OR IGNORE INTO wa_capture_destinations
            SELECT message_id, target_id, NULL FROM synced
            WHERE group_jid LIKE '%@g.us' ORDER BY created_at, target_id`);
        }
      }
      db.exec('CREATE TABLE IF NOT EXISTS capture_metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL)');
      if (!db.prepare("SELECT 1 FROM capture_metadata WHERE key='legacy_zip_cutover'").get()) {
        const imported = db.prepare("SELECT 1 FROM outbox WHERE group_jid='import' LIMIT 1").get()
          || (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='synced'").get()
            && db.prepare("SELECT 1 FROM synced WHERE group_jid='import' LIMIT 1").get());
        // No old submission IDs can be recovered from content digests. Retain a
        // conservative cutover across restarts, including later routing enablement.
        db.prepare("INSERT INTO capture_metadata VALUES ('legacy_zip_cutover', ?)").run(imported ? Date.now() : 0);
      }
    }).immediate();
  }

  get legacyZipCutover(): number | null {
    const row = this.db.prepare("SELECT value FROM capture_metadata WHERE key='legacy_zip_cutover'").get() as { value: number };
    return row.value || null;
  }

  acceptsSubmission(messageId: string, timestampSeconds: number): boolean {
    if (this.get(messageId)) return true;
    const cutoff = this.legacyZipCutover;
    return cutoff === null || (Number.isFinite(timestampSeconds) && timestampSeconds * 1000 > cutoff);
  }

  get(messageId: string): CaptureDestination | undefined {
    return this.db.prepare(`SELECT target_id AS targetId, album_name AS albumName
      FROM wa_capture_destinations WHERE message_id = ?`).get(messageId) as CaptureDestination | undefined;
  }

  /** Album may resolve after a ZIP download; fill it once, before any file is queued. */
  claim(messageId: string, targetId: string, albumName?: string): CaptureDestination {
    return this.db.transaction(() => {
      this.db.prepare(`INSERT INTO wa_capture_destinations VALUES (?, ?, ?)
        ON CONFLICT(message_id) DO NOTHING`).run(messageId, targetId, albumName ?? null);
      if (albumName !== undefined) {
        this.db.prepare(`UPDATE wa_capture_destinations SET album_name = ?
          WHERE message_id = ? AND target_id = ? AND album_name IS NULL`).run(albumName, messageId, targetId);
      }
      return this.get(messageId)!;
    }).immediate();
  }
}
