import type Database from 'better-sqlite3';

export interface CaptureDestination { targetId: string; albumName: string | null }

/** First destination of a WhatsApp submission, retained even if its media is lost. */
export class CaptureStore {
  constructor(private readonly db: Database.Database) {
    db.transaction(() => {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wa_capture_destinations'").get()) return;
      db.exec(`CREATE TABLE IF NOT EXISTS wa_capture_destinations (
        message_id TEXT PRIMARY KEY, target_id TEXT NOT NULL, album_name TEXT
      )`);
      // Upgrade existing captured media too. Queued rows know their album;
      // synced rows from older versions only know the owner. Imports have
      // content identities and deliberately do not create WhatsApp receipts.
      db.exec(`INSERT OR IGNORE INTO wa_capture_destinations
        SELECT message_id, target_id, album_name FROM outbox
        WHERE group_jid LIKE '%@g.us' ORDER BY created_at, target_id`);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='synced'").get()) {
        db.exec(`INSERT OR IGNORE INTO wa_capture_destinations
          SELECT message_id, target_id, NULL FROM synced
          WHERE group_jid LIKE '%@g.us' ORDER BY created_at, target_id`);
      }
    }).immediate();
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
