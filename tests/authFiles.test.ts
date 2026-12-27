import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import makeWASocket from '@whiskeysockets/baileys';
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
  writeFileSync(creds, '{}');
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
