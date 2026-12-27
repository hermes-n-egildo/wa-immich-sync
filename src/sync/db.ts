import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { databaseFiles, makePrivate } from '../util/access.ts';

/**
 * Open a sqlite database: the login data, or the one used by both the dedup store
 * and the outbox. Those two must share one connection: moving a row from `outbox` to `synced` is a
 * single transaction, and sqlite transactions do not span connections.
 *
 * `busyTimeoutMs`: how long a write waits, blocking the process, for another
 * connection that is writing.
 */
export function openDb(path: string, busyTimeoutMs = 5_000): Database.Database {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
    // Created here rather than by SQLite so that it is private before it has content.
    // Appending nothing leaves alone one that another process has just created.
    if (!existsSync(path)) writeFileSync(path, '', { flag: 'a', mode: 0o600 });
    // SQLite gives the files it creates next to it the same permissions.
    databaseFiles(path).forEach(makePrivate);
  }
  const db = new Database(path, { timeout: busyTimeoutMs });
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
