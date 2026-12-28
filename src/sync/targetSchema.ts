import type Database from 'better-sqlite3';

/** Upgrade both existing media tables together. Login databases never call this. */
export function migrateTargets(db: Database.Database): void {
  const tables = ['synced', 'outbox'].filter((name) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  db.transaction(() => {
    for (const name of tables) {
      const columns = db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[];
      if (columns.some((c) => c.name === 'target_id')) continue;
      // Old ZIP submissions have no receipts, even when every imported row
      // was later dropped. Set the cutover for every legacy media schema,
      // atomically with migration, rather than inferring history from rows.
      db.exec('CREATE TABLE IF NOT EXISTS capture_metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL)');
      db.prepare("INSERT OR IGNORE INTO capture_metadata VALUES ('legacy_zip_cutover', ?)").run(Date.now());
      const definitions = name === 'synced'
        ? 'group_jid TEXT NOT NULL, immich_asset_id TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL, captured_at INTEGER'
        : `group_jid TEXT NOT NULL, album_name TEXT NOT NULL, file_path TEXT NOT NULL,
           file_name TEXT NOT NULL, mime_type TEXT NOT NULL, captured_at INTEGER NOT NULL,
           attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL,
           next_try_at INTEGER NOT NULL DEFAULT 0`;
      db.exec(`ALTER TABLE ${name} RENAME TO ${name}_before_targets`);
      db.exec(`CREATE TABLE ${name} (target_id TEXT NOT NULL DEFAULT 'default',
        source TEXT NOT NULL DEFAULT 'whatsapp', message_id TEXT NOT NULL, ${definitions},
        PRIMARY KEY(target_id, source, message_id))`);
      const names = columns.map((c) => c.name).join(', ');
      db.exec(`INSERT INTO ${name} (${names}) SELECT ${names} FROM ${name}_before_targets`);
      db.exec(`DROP TABLE ${name}_before_targets`);
    }
  }).immediate();
}

/** Separate files as well as SQLite keys; a target must never unlink another's bytes. */
export function stageIdentity(messageId: string, targetId = 'default'): string {
  return targetId === 'default' ? messageId : JSON.stringify([targetId, 'whatsapp', messageId]);
}
