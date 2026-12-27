import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import pino from 'pino';
import { openDb } from '../src/sync/db.ts';
import { ensureOutboxDirWritable, stageFile } from '../src/sync/staging.ts';
import { makeDirPrivate, warnIfExposed } from '../src/util/access.ts';
import { setDefaultAcl } from './helpers/defaultAcl.ts';

/** What another user's files do: they can be written if permissions allow, but not changed to private. */
const chmod = vi.hoisted(() => ({ fails: false }));
vi.mock('node:fs', async (importActual) => {
  const actual = await importActual<typeof import('node:fs')>();
  return {
    ...actual,
    chmodSync: (...args: Parameters<typeof actual.chmodSync>) => {
      if (chmod.fails) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      actual.chmodSync(...args);
    },
  };
});

const mode = (path: string) => statSync(path).mode & 0o777;
const logger = pino({ level: 'silent' });
let umask: number;
beforeEach(() => {
  umask = process.umask(0o077);
});
afterEach(() => {
  chmod.fails = false;
  process.umask(umask);
  vi.restoreAllMocks();
});

it('creates photos and the database private where a default ACL applies and permissions cannot be changed', async ({ skip }) => {
  const parent = mkdtempSync(join(tmpdir(), 'access-'));
  skip(!setDefaultAcl(parent), 'no ACL support');
  const [outbox, db] = [join(parent, 'outbox'), join(parent, 'synced.db')];
  mkdirSync(outbox); // as if someone else had created it
  expect(mode(outbox)).toBe(0o755);

  chmod.fails = true;
  await ensureOutboxDirWritable(outbox, []);
  expect(mode(await stageFile(outbox, 'a', Buffer.from('photo')))).toBe(0o600);
  expect(mode(join(outbox, 'tmp'))).toBe(0o700);
  const open = openDb(db);
  open.exec('CREATE TABLE t (x)');
  expect([db, `${db}-wal`, `${db}-shm`].map(mode)).toEqual([0o600, 0o600, 0o600]);
  open.close();

  const warnings = vi.spyOn(logger, 'warn');
  warnIfExposed(logger, outbox, db);
  expect(warnings).toHaveBeenCalledWith({ exposed: [outbox] }, expect.any(String));
});

it('warns about an existing database it cannot make private, and only then', () => {
  const parent = mkdtempSync(join(tmpdir(), 'access-'));
  const db = join(parent, 'synced.db');
  writeFileSync(db, '');
  chmodSync(db, 0o644);
  const warnings = vi.spyOn(logger, 'warn');
  chmod.fails = true;
  openDb(db).close();
  warnIfExposed(logger, join(parent, 'outbox'), db);
  expect(warnings).toHaveBeenCalledWith({ exposed: [db] }, expect.any(String));

  chmod.fails = false;
  warnings.mockClear();
  warnIfExposed(logger, join(parent, 'outbox'), db);
  expect(mode(db)).toBe(0o600);
  expect(warnings).not.toHaveBeenCalled();
});

it('makes a directory and what it holds private, and accepts a missing one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'access-'));
  const file = join(dir, 'photo');
  writeFileSync(file, '');
  chmodSync(file, 0o644);
  expect(makeDirPrivate(dir)).toBe(true);
  expect(mode(file)).toBe(0o600);
  expect(makeDirPrivate(join(dir, 'missing'))).toBe(true);
  expect(existsSync(join(dir, 'missing'))).toBe(false);
});
