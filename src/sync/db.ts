import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

/**
 * Open the sqlite database used by both the dedup store and the outbox.
 * They must share one connection: moving a row from `outbox` to `synced` is a
 * single transaction, and sqlite transactions do not span connections.
 */
export function openDb(path: string): Database.Database {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
    // Created here rather than by SQLite so that it is private before it has content.
    // Appending nothing leaves alone one that another process has just created.
    if (!existsSync(path)) writeFileSync(path, '', { flag: 'a' });
    restrictAccess(path);
  }
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  // WAL's default synchronous level is NORMAL, which fsyncs the WAL only at
  // checkpoints — a commit can return success and still be lost on power
  // loss. staging.ts's fsync-the-parent-directory argument (and the wider
  // stage-bytes-then-insert-row ordering the outbox depends on) is written
  // assuming a committed outbox row is durable; that assumption is false
  // under NORMAL. FULL fsyncs the WAL on every commit, closing that gap.
  db.pragma('synchronous = FULL');
  return db;
}

/**
 * Take away other users' access to the database. One from an earlier version can be
 * open to them, and so can a new one where a default ACL overrides the umask. SQLite
 * gives the files it creates next to it the same permissions.
 */
function restrictAccess(path: string): void {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    const mode = statSync(file, { throwIfNoEntry: false })?.mode ?? 0;
    try {
      if (mode & 0o077) chmodSync(file, mode & 0o700);
    } catch {
      // Not the owner. It can still be used, with the permissions it has.
    }
  }
}
