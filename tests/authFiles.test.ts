import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import makeWASocket, { BufferJSON, initAuthCreds, type AuthenticationState } from '@whiskeysockets/baileys';
import pino from 'pino';
import { startWaClient } from '../src/wa/client.ts';

/** startWaClient with Baileys' real file storage; only the network is faked. */
vi.mock('@whiskeysockets/baileys', async (importActual) => ({
  ...(await importActual<typeof import('@whiskeysockets/baileys')>()),
  default: vi.fn(() => ({ ev: new EventEmitter(), ws: new EventEmitter(), end: vi.fn() })),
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
});

async function start(authDir: string): Promise<() => void> {
  await startWaClient({ authDir, syncFullHistory: false, logger, onMessage: () => {} });
  const sock = vi.mocked(makeWASocket).mock.results.at(-1)!.value as unknown as { ev: EventEmitter };
  return () => void sock.ev.emit('creds.update', {});
}

const validCreds = (): string => JSON.stringify(initAuthCreds(), BufferJSON.replacer);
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
  chmodSync(dir, 0o555);
  const saveCreds = await start(dir);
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
  expect(err).toMatchObject({ message: expect.stringContaining('npm run pair') });
  // Everything a logger could print: message, stack, cause and other fields.
  expect(inspect(err, { depth: null, showHidden: true })).not.toContain('c2V');
});

it.each(['null', '{}', '[]', '"text"'])('refuses credentials that are valid JSON but not credentials: %s', async (content) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  writeFileSync(join(dir, 'creds.json'), content);
  await expect(start(dir)).rejects.toThrow('npm run pair');
  expect(readFileSync(join(dir, 'creds.json'), 'utf8')).toBe(content);
  // Also as the only backup, which Baileys would read next.
  writeFileSync(join(dir, 'creds.json'), 'c2VjcmV0');
  writeFileSync(join(dir, 'creds.json.bak'), content);
  await expect(start(dir)).rejects.toThrow('npm run pair');
});

it.each(['{"a', 'null', '{}'])('recovers damaged credentials from a good backup, and keeps that backup good: %s', async (damaged) => {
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

it('reports a key damaged while running without quoting any of it, and recovers on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  await start(dir);
  const read = () => {
    const { auth } = vi.mocked(makeWASocket).mock.lastCall![0] as { auth: AuthenticationState };
    return auth.keys.get('app-state-sync-version', ['regular']);
  };
  writeFileSync(join(dir, 'app-state-sync-version-regular.json'), 'c2VjcmV0');
  const err = await Promise.resolve(read()).catch((e: unknown) => e);
  expect(err).toMatchObject({ message: expect.stringMatching(/app-state-sync-version-regular\.json is damaged; restart/) });
  expect(inspect(err, { depth: null, showHidden: true })).not.toContain('c2V');

  await start(dir);
  expect(await read()).toEqual({});
});
