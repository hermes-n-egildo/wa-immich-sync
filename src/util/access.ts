import { chmodSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../logger.ts';

/**
 * Take away other users' access to a file or directory, if it exists, and return
 * whether they have none now. This fails for another user's files, and on mounts
 * without permissions. The umask is not enough: a default ACL on a parent
 * directory overrides it, and what an earlier version created may be open.
 */
export function makePrivate(path: string): boolean {
  try {
    const { mode } = statSync(path);
    if (mode & 0o077) chmodSync(path, mode & 0o700);
    return (statSync(path).mode & 0o077) === 0;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** The same for a directory and what it holds; a private one protects all of it. */
export function makeDirPrivate(dir: string): boolean {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    // Missing, or not usable; whoever needs it reports that.
  }
  for (const name of names) makePrivate(join(dir, name));
  return makePrivate(dir);
}

/** The database and the files SQLite keeps next to it. */
export const databaseFiles = (path: string): string[] => [path, `${path}-wal`, `${path}-shm`];

/** Warn about queued media or a database that other users can still access. */
export function warnIfExposed(logger: Logger, outboxDir: string, dedupDb: string): void {
  const exposed = databaseFiles(dedupDb).filter((path) => !makePrivate(path));
  if (!makeDirPrivate(outboxDir)) exposed.unshift(outboxDir);
  if (exposed.length > 0) {
    logger.warn({ exposed }, 'other users may be able to access these; the user this runs as must own them');
  }
}
