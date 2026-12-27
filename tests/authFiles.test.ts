import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import makeWASocket, { BufferJSON, initAuthCreds, type AuthenticationState } from '@whiskeysockets/baileys';
import pino from 'pino';
import { openDb } from '../src/sync/db.ts';
import { ensureOutboxDirWritable } from '../src/sync/staging.ts';
import { startWaClient, type WaClientOptions } from '../src/wa/client.ts';
import { silentWaServer } from './helpers/silentWaServer.ts';

/** startWaClient with Baileys' real file storage; only the network is faked. */
vi.mock('@whiskeysockets/baileys', async (importActual) => ({
  ...(await importActual<typeof import('@whiskeysockets/baileys')>()),
  default: vi.fn(() => ({ ev: Object.assign(new EventEmitter(), { flush: vi.fn() }), ws: new EventEmitter(), end: vi.fn() })),
  fetchLatestBaileysVersion: vi.fn(async () => ({ version: [2, 3000, 0] })),
}));

const logger = pino({ level: 'silent' });
let umask: number;
beforeEach(() => {
  umask = process.umask(0o022);
});
afterEach(() => {
  process.umask(umask);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function start(authDir: string, onMessage: WaClientOptions['onMessage'] = () => {}): Promise<() => void> {
  await startWaClient({ authDir, syncFullHistory: false, logger, onMessage });
  const sock = vi.mocked(makeWASocket).mock.results.at(-1)!.value as unknown as { ev: EventEmitter };
  return () => void sock.ev.emit('creds.update', {});
}

const validCreds = (): string => JSON.stringify(initAuthCreds(), BufferJSON.replacer);
/** Credentials of a device that is linked to an account. */
const pairedCreds = (): string =>
  JSON.stringify(
    { ...initAuthCreds(), me: { id: '15550000001:2@s.whatsapp.net' }, account: { details: Buffer.alloc(1) } },
    BufferJSON.replacer,
  );
const pick = (creds: string) => {
  const { registrationId, me } = JSON.parse(creds);
  return { registrationId, ...(me && { me }) };
};
const mode = (path: string) => (statSync(path, { throwIfNoEntry: false })?.mode ?? 0) & 0o777;

it('keeps login files private, including the temporary and backup ones', async () => {
  const errors = vi.spyOn(logger, 'error');
  const dir = join(mkdtempSync(join(tmpdir(), 'auth-files-')), 'auth');
  const saveCreds = await start(dir);
  const creds = join(dir, 'creds.json');

  saveCreds();
  await expect.poll(() => mode(creds)).toBe(0o600);
  saveCreds();
  await expect.poll(() => mode(`${creds}.bak`)).toBe(0o600);
  await expect.poll(() => mode(creds)).toBe(0o600);
  expect(mode(dir)).toBe(0o700);

  // Make the final rename fail so the temporary file stays behind.
  const blocked = join(mkdtempSync(join(tmpdir(), 'auth-files-')), 'auth');
  const saveBlocked = await start(blocked);
  mkdirSync(join(blocked, 'creds.json'));
  mkdirSync(join(blocked, 'creds.json.bak', 'x'), { recursive: true });
  saveBlocked();
  await expect.poll(() => errors.mock.calls.length).toBe(1);
  expect(mode(join(blocked, 'creds.json.tmp'))).toBe(0o600);
});

it('makes login files that other users could read private, and their backups', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'auth-files-')), 'auth');
  mkdirSync(dir);
  const creds = join(dir, 'creds.json');
  writeFileSync(creds, validCreds());
  expect([mode(dir), mode(creds)]).toEqual([0o755, 0o644]);

  const saveCreds = await start(dir);
  expect(mode(dir)).toBe(0o700);
  saveCreds();
  await expect.poll(() => mode(`${creds}.bak`)).toBe(0o600);
  await expect.poll(() => mode(creds)).toBe(0o600);
});

// Root ignores directory permissions.
it.skipIf(process.getuid?.() === 0)('reports login data it cannot save instead of crashing', async () => {
  const errors = vi.spyOn(logger, 'error');
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  const saveCreds = await start(dir);
  chmodSync(dir, 0o555);
  saveCreds();
  await expect.poll(() => errors.mock.calls.length).toBe(1);
  expect(errors.mock.calls[0]![0]).toMatchObject({ err: expect.stringContaining('EACCES') });

  // The next update succeeds once the directory is writable again.
  chmodSync(dir, 0o755);
  saveCreds();
  await expect.poll(() => mode(join(dir, 'creds.json'))).toBe(0o600);
});

it('reports a damaged creds.json without quoting any of it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  writeFileSync(join(dir, 'creds.json'), 'c2VjcmV0');
  const err = await start(dir).catch((e: unknown) => e);
  expect(err).toMatchObject({ message: expect.stringMatching(/^creds\.json in .* is damaged .*npm run pair/) });
  // Everything a logger could print: message, stack, cause and other fields.
  expect(inspect(err, { depth: null, showHidden: true })).not.toContain('c2V');
});

/** Credentials that have every field, with one of them emptied or cut short. */
const incompleteCreds = (field: string, value: unknown): string =>
  JSON.stringify({ ...initAuthCreds(), [field]: value }, BufferJSON.replacer);
const INCOMPLETE = [
  JSON.stringify({ noiseKey: {}, signedIdentityKey: {}, signedPreKey: {} }),
  incompleteCreds('noiseKey', { public: Buffer.alloc(32), private: Buffer.alloc(0) }),
  incompleteCreds('signedPreKey', { ...initAuthCreds().signedPreKey, signature: Buffer.alloc(63) }),
  incompleteCreds('registrationId', undefined),
];

it.each(['null', '{}', '[]', '"text"', ...INCOMPLETE])('refuses credentials that are valid JSON but not credentials: %s', async (content) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  writeFileSync(join(dir, 'creds.json'), content);
  await expect(start(dir)).rejects.toThrow(/^creds\.json in .*npm run pair/);
  expect(readFileSync(join(dir, 'creds.json'), 'utf8')).toBe(content);
  // Also as the only backup, which Baileys would read next.
  writeFileSync(join(dir, 'creds.json'), 'c2VjcmV0');
  writeFileSync(join(dir, 'creds.json.bak'), content);
  await expect(start(dir)).rejects.toThrow(/^creds\.json\.bak in .*npm run pair/);
});

it('does not suggest pairing again when the credentials cannot be read for another reason', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  mkdirSync(join(dir, 'creds.json'));
  const err = (await start(dir).catch((e: unknown) => e)) as Error;
  expect(err.message).toMatch(/EISDIR/);
  expect(err.message).not.toContain('npm run pair');
});

it.each(['{"a', 'null', '{}', ...INCOMPLETE])('recovers damaged credentials from a good backup, and keeps that backup good: %s', async (damaged) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  const creds = validCreds();
  writeFileSync(join(dir, 'creds.json'), damaged);
  writeFileSync(join(dir, 'creds.json.bak'), creds);
  const saveCreds = await start(dir);
  const { auth } = vi.mocked(makeWASocket).mock.lastCall![0];
  const { registrationId } = JSON.parse(creds);
  expect(auth.creds.registrationId).toBe(registrationId);
  expect(readFileSync(join(dir, 'creds.json.damaged'), 'utf8')).toBe(damaged);

  // The save moves the current file over the backup before the new one is in place.
  saveCreds();
  await expect.poll(() => mode(join(dir, 'creds.json'))).toBe(0o600);
  for (const name of ['creds.json', 'creds.json.bak'])
    expect(JSON.parse(readFileSync(join(dir, name), 'utf8')).registrationId).toBe(registrationId);
});

it.each([
  { current: 'lost its pairing', saved: validCreds(), backup: pairedCreds(), used: 'backup' },
  { current: 'is not paired yet', saved: validCreds(), backup: validCreds(), used: 'saved' },
  { current: 'is paired', saved: pairedCreds(), backup: validCreds(), used: 'saved' },
  { current: 'is paired like its backup', saved: pairedCreds(), backup: pairedCreds(), used: 'saved' },
] as const)('uses the $used credentials when creds.json $current', async ({ used, ...files }) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  writeFileSync(join(dir, 'creds.json'), files.saved);
  writeFileSync(join(dir, 'creds.json.bak'), files.backup);
  await start(dir);
  const { registrationId, me } = vi.mocked(makeWASocket).mock.lastCall![0].auth.creds;
  expect({ registrationId, me }).toEqual({ me: undefined, ...pick(files[used]) });
});

/** Give new files in a directory these permissions whatever the umask; false where unsupported. */
function setDefaultAcl(dir: string): boolean {
  const code = `import os, struct, sys
os.setxattr(sys.argv[1], 'system.posix_acl_default', struct.pack('<I', 2) + b''.join(
  struct.pack('<HHI', tag, perm, 0xffffffff) for tag, perm in [(1, 7), (4, 5), (32, 5)]))`;
  return spawnSync('python3', ['-c', code, dir]).status === 0;
}

it('keeps files private where a default ACL overrides the umask', async ({ skip }) => {
  const parent = mkdtempSync(join(tmpdir(), 'auth-files-'));
  skip(!setDefaultAcl(parent), 'no ACL support');
  process.umask(0o077);
  mkdirSync(join(parent, 'other'));
  expect(mode(join(parent, 'other'))).toBe(0o755);

  await start(join(parent, 'auth'));
  await ensureOutboxDirWritable(join(parent, 'outbox'), []);
  openDb(join(parent, 'synced.db')).exec('CREATE TABLE t (x)').close();
  expect(['auth', 'outbox', 'synced.db'].map((name) => mode(join(parent, name)))).toEqual([0o700, 0o700, 0o600]);
});

it('reports a key damaged while running without quoting any of it, and recovers on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  await start(dir);
  const read = () => {
    const { auth } = vi.mocked(makeWASocket).mock.lastCall![0] as { auth: AuthenticationState };
    return auth.keys.get('app-state-sync-version', ['regular']);
  };
  writeFileSync(join(dir, 'app-state-sync-version-regular.json'), 'c2VjcmV0');
  const err = await Promise.resolve(read()).catch((e: unknown) => e);
  expect(err).toMatchObject({ message: expect.stringMatching(/app-state-sync-version-regular\.json is damaged; it is set aside at the next connection/) });
  expect(inspect(err, { depth: null, showHidden: true })).not.toContain('c2V');

  await start(dir);
  expect(await read()).toEqual({});
});

it('does not open the login data while 6.x records that a later start would delete remain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  const record = join(dir, 'sender-key-memory-1@g.us.json');
  mkdirSync(record); // cannot be removed like a file
  vi.mocked(makeWASocket).mockClear();
  await expect(start(dir)).rejects.toThrow('cannot prepare the login data');
  expect(makeWASocket).not.toHaveBeenCalled();

  rmdirSync(record);
  await start(dir);
  expect(makeWASocket).toHaveBeenCalledTimes(1);
});

describe('reconnecting', () => {
  const sockets = () => vi.mocked(makeWASocket).mock;
  const registrationId = () => sockets().lastCall![0].auth.creds.registrationId;

  /** A connected client with credentials and their backup on disk; `drop` ends its connection. */
  async function connected() {
    const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
    const path = join(dir, 'creds.json');
    const creds = validCreds();
    for (const name of [path, `${path}.bak`]) writeFileSync(name, creds);
    vi.mocked(makeWASocket).mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const saveCreds = await start(dir);
    const { ev } = sockets().results[0]!.value as unknown as { ev: EventEmitter };
    const drop = () => void ev.emit('connection.update', { connection: 'close' });
    const { keys } = (sockets().calls[0]![0] as { auth: AuthenticationState }).auth;
    return { dir, path, creds, id: JSON.parse(creds).registrationId as number, saveCreds, keys, drop };
  }

  it('recovers damaged credentials from a good backup', async () => {
    const { path, id, drop } = await connected();
    writeFileSync(path, 'null');
    drop();
    vi.advanceTimersByTime(5_000);
    await expect.poll(() => sockets().calls.length).toBe(2);
    expect(registrationId()).toBe(id);
  });

  it('keeps trying while the credentials are unusable', async () => {
    const errors = vi.spyOn(logger, 'error');
    const { path, creds, id, drop } = await connected();
    for (const name of [path, `${path}.bak`]) writeFileSync(name, 'null');
    drop();
    for (const failures of [1, 2]) {
      await expect.poll(() => vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(10_000);
      await expect.poll(() => errors.mock.calls.length).toBe(failures);
    }
    expect(sockets().calls).toHaveLength(1);

    writeFileSync(path, creds);
    await expect.poll(() => vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(20_000);
    await expect.poll(() => sockets().calls.length).toBe(2);
    expect(registrationId()).toBe(id);
  });

  it('processes messages Baileys was holding back when the connection was lost', async () => {
    const actual = await vi.importActual<typeof import('@whiskeysockets/baileys')>('@whiskeysockets/baileys');
    const server = await silentWaServer();
    vi.mocked(makeWASocket).mockImplementationOnce((config) =>
      actual.default({ ...config, waWebSocketUrl: server.url, logger }),
    );
    const received: unknown[] = [];
    await start(mkdtempSync(join(tmpdir(), 'auth-files-')), (_, { key }) => void received.push(key.id));
    const sock = sockets().results.at(-1)!.value as ReturnType<typeof makeWASocket>;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    sock.ev.buffer();
    sock.ev.emit('messages.upsert', { type: 'append', messages: [{ key: { id: 'A' } }, { key: { id: 'B' } }] });
    expect(received).toEqual([]);
    await sock.end(new Error('connection lost'));
    server.close();
    await expect.poll(() => received).toEqual(['A', 'B']);
  });

  it('refuses keys from the old connection, which could be older than the new ones', async () => {
    const { dir, keys, drop } = await connected();
    await keys.set({ session: { '1.0': Buffer.of(1) } });
    drop();
    await expect(keys.set({ session: { '1.0': Buffer.of(2) } })).rejects.toThrow('closed connection');
    expect(readFileSync(join(dir, 'session-1.0.json'), 'utf8')).toContain('AQ==');
  });

  it('waits for keys the old connection is still saving', async () => {
    const { dir, keys, drop } = await connected();
    const file = join(dir, 'session-1.0.json');
    // A save blocks on this pipe until something reads from it.
    execFileSync('mkfifo', [`${file}.tmp`]);
    const saving = keys.set({ session: { '1.0': Buffer.of(1) } });
    drop();
    vi.advanceTimersByTime(5_000);
    await delay(200); // more than a reconnect takes here
    expect(sockets().calls).toHaveLength(1);
    // What the save moves into place should be a normal file.
    renameSync(`${file}.tmp`, `${file}.pipe`);
    writeFileSync(`${file}.tmp`, '{}');
    await readFile(`${file}.pipe`);
    await saving;
    await expect.poll(() => sockets().calls.length).toBe(2);
  });

  it('sets damaged keys aside, naming them in the log', async () => {
    const warnings = vi.spyOn(logger, 'warn');
    const { dir, drop } = await connected();
    writeFileSync(join(dir, 'session-1.0.json'), '{"a');
    drop();
    vi.advanceTimersByTime(5_000);
    await expect.poll(() => sockets().calls.length).toBe(2);
    expect(existsSync(join(dir, 'session-1.0.json.damaged'))).toBe(true);
    expect(warnings).toHaveBeenCalledWith({ damaged: ['session-1.0.json'] }, expect.any(String));
  });

  it('does not set credentials aside while the old connection is replacing them', async () => {
    const { path, creds, id, saveCreds, drop } = await connected();
    writeFileSync(path, 'null');
    // A save blocks on this pipe until something reads from it.
    execFileSync('mkfifo', [`${path}.tmp`]);
    saveCreds();
    drop();
    vi.advanceTimersByTime(5_000);
    await delay(200); // more than a reconnect takes here
    expect(existsSync(`${path}.damaged`)).toBe(false);
    // What the save moves into place should be a normal file.
    renameSync(`${path}.tmp`, `${path}.pipe`);
    writeFileSync(`${path}.tmp`, creds);
    await readFile(`${path}.pipe`);
    await expect.poll(() => sockets().calls.length).toBe(2);
    expect(existsSync(`${path}.damaged`)).toBe(false);
    expect(registrationId()).toBe(id);
  });
});
