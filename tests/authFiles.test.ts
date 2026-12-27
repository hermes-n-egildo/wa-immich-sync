import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import makeWASocket, {
  addTransactionCapability,
  BufferJSON,
  DEFAULT_CONNECTION_CONFIG,
  initAuthCreds,
  proto,
  type AuthenticationState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { openDb } from '../src/sync/db.ts';
import { writeHeartbeat } from '../src/health/heartbeat.ts';
import { ensureOutboxDirWritable } from '../src/sync/staging.ts';
import { UPGRADE_MARKER } from '../src/wa/authUpgrade.ts';
import { startWaClient, type WaClientOptions } from '../src/wa/client.ts';
import fixture from './fixtures/baileys6-sender-keys.json' with { type: 'json' };
import { setDefaultAcl } from './helpers/defaultAcl.ts';
import { silentWaServer } from './helpers/silentWaServer.ts';

/** startWaClient with Baileys' real file storage; only the network is faked. */
vi.mock('@whiskeysockets/baileys', async (importActual) => ({
  ...(await importActual<typeof import('@whiskeysockets/baileys')>()),
  default: vi.fn(() => ({ ev: Object.assign(new EventEmitter(), { flush: vi.fn(), process: vi.fn() }), ws: new EventEmitter(), end: vi.fn() })),
  fetchLatestBaileysVersion: vi.fn(async () => ({ version: [2, 3000, 0] })),
}));

/** So that a test can make it fail, as for another user's file. */
vi.mock('node:fs', async (importActual) => {
  const actual = await importActual<typeof import('node:fs')>();
  return { ...actual, chmodSync: vi.fn(actual.chmodSync) };
});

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
const pairedCreds = (changes: object = {}): string =>
  JSON.stringify(
    {
      ...initAuthCreds(),
      me: { id: '15550000001:2@s.whatsapp.net', lid: '900000000001:2@lid' },
      // As pairing sets it.
      account: proto.ADVSignedDeviceIdentity.create({
        details: Buffer.alloc(8, 1),
        accountSignatureKey: Buffer.alloc(32, 1),
        accountSignature: Buffer.alloc(64, 1),
        deviceSignature: Buffer.alloc(64, 1),
      }),
      ...changes,
    },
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
  writeFileSync(join(blocked, 'creds.json'), validCreds());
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
  incompleteCreds('nextPreKeyId', undefined),
  incompleteCreds('firstUnuploadedPreKeyId', undefined),
  ...[{}, { id: 'x' }, { id: 'x:2@s.whatsapp.net' }, { id: '@s.whatsapp.net' }, { id: '15550000001@s.whatsapp.net' }].map((me) => pairedCreds({ me })),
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
  { current: 'has a damaged identity', saved: pairedCreds({ me: { id: '1555' } }), backup: pairedCreds(), used: 'backup' },
  { current: 'lost its account data', saved: pairedCreds({ account: { details: '' } }), backup: pairedCreds(), used: 'backup' },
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

it.each<{ when: string; files: Record<string, string> }>([
  { when: 'there were none before', files: {} },
  { when: 'the previous ones had just become the backup', files: { 'creds.json.bak': validCreds() } },
  { when: 'the previous ones were still in place', files: { 'creds.json': validCreds() } },
])('uses the credentials of an interrupted first save after pairing when $when', async ({ files }) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  const paired = pairedCreds();
  for (const [name, content] of Object.entries({ ...files, 'creds.json.tmp': paired })) writeFileSync(join(dir, name), content);
  await start(dir);
  expect(vi.mocked(makeWASocket).mock.lastCall![0].auth.creds).toMatchObject(pick(paired));
  expect(readFileSync(join(dir, 'creds.json'), 'utf8')).toBe(paired);
});

it('uses the credentials of an interrupted very first save, before pairing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  const first = validCreds();
  writeFileSync(join(dir, 'creds.json.tmp'), first);
  await start(dir);
  expect(vi.mocked(makeWASocket).mock.lastCall![0].auth.creds).toMatchObject(pick(first));
  expect(readFileSync(join(dir, 'creds.json'), 'utf8')).toBe(first);
});

it.each(['creds.json', 'creds.json.bak'])('does not start over unpaired when %s is damaged and a save was interrupted', async (name) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  writeFileSync(join(dir, name), '{"a');
  writeFileSync(join(dir, 'creds.json.tmp'), validCreds());
  await expect(start(dir)).rejects.toThrow(/is damaged/);
});

it.each([
  { damaged: '{"a', damagedCreds: '{"a' },
  { damaged: 'null', damagedCreds: '{}' },
])('keeps a good backup when a file is damaged while running: $damaged', async ({ damaged, damagedCreds }) => {
  const warnings = vi.spyOn(logger, 'warn');
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  const creds = validCreds();
  for (const name of ['creds.json', 'creds.json.bak']) writeFileSync(join(dir, name), creds);
  const saveCreds = await start(dir);
  const { keys } = (vi.mocked(makeWASocket).mock.lastCall![0] as { auth: AuthenticationState }).auth;
  const id = 'a/b';
  const set = (n: number) => keys.set({ 'app-state-sync-key': { [id]: { keyData: Buffer.of(n) } } } as never);
  await set(1);
  await set(2);
  const key = 'app-state-sync-key-a__b.json';
  const backup = readFileSync(join(dir, `${key}.bak`), 'utf8');

  writeFileSync(join(dir, 'creds.json'), damagedCreds);
  writeFileSync(join(dir, key), damaged);
  saveCreds();
  await set(3);
  expect(readFileSync(join(dir, `${key}.bak`), 'utf8')).toBe(backup);
  expect(readFileSync(join(dir, 'creds.json.bak'), 'utf8')).toBe(creds);
  expect(readFileSync(join(dir, 'creds.json'), 'utf8')).toBe(creds);
  for (const [name, content] of [['creds.json', damagedCreds], [key, damaged]] as const) {
    expect(readFileSync(join(dir, `${name}.damaged`), 'utf8')).toBe(content);
    expect(warnings).toHaveBeenCalledWith({ damaged: [name] }, expect.any(String));
  }
  // Good files still become the backup.
  await set(4);
  expect(JSON.parse(readFileSync(join(dir, `${key}.bak`), 'utf8'))).toEqual(JSON.parse(JSON.stringify({ keyData: Buffer.of(3) }, BufferJSON.replacer)));
});

it('keeps a good backup of a group key cut short while running, and leaves other records alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  await start(dir);
  const { keys } = (vi.mocked(makeWASocket).mock.lastCall![0] as { auth: AuthenticationState }).auth;
  const good = JSON.parse(fixture.lid.content, BufferJSON.reviver);
  const set = () => keys.set({ 'sender-key': { 'g@g.us::1_1::2': good }, 'sender-key-memory': { 'g@g.us': { a: true } } } as never);
  await set();
  await set();
  const [path, memory] = [join(dir, 'sender-key-g@g.us--1_1--2.json'), join(dir, 'sender-key-memory-g@g.us.json')];
  const text = readFileSync(path, 'utf8');
  writeFileSync(path, JSON.stringify(Buffer.from('[{"senderKeyId":1,"senderCh'), BufferJSON.replacer));
  await set();
  expect(readFileSync(`${path}.bak`, 'utf8')).toBe(text);
  expect([path, memory].map((file) => existsSync(`${file}.damaged`))).toEqual([true, false]);
});

it('finishes a save of paired credentials that was interrupted at the end', async () => {
  const warnings = vi.spyOn(logger, 'warn');
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  const [older, newer] = [pairedCreds({ nextPreKeyId: 1 }), pairedCreds({ nextPreKeyId: 31 })];
  writeFileSync(join(dir, 'creds.json'), older);
  writeFileSync(join(dir, 'creds.json.bak'), validCreds());
  writeFileSync(join(dir, 'creds.json.tmp'), newer);
  await start(dir);
  expect(vi.mocked(makeWASocket).mock.lastCall![0].auth.creds.nextPreKeyId).toBe(31);
  expect(readFileSync(join(dir, 'creds.json.bak'), 'utf8')).toBe(older);
  expect(warnings).not.toHaveBeenCalled();
});

it.each([
  { what: 'half a file', content: '{"a' },
  { what: 'credentials that are not paired', content: validCreds() },
])('ignores $what left by an interrupted save', async ({ content }) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  const saved = pairedCreds();
  writeFileSync(join(dir, 'creds.json.bak'), saved);
  writeFileSync(join(dir, 'creds.json.tmp'), content);
  await start(dir);
  expect(vi.mocked(makeWASocket).mock.lastCall![0].auth.creds).toMatchObject(pick(saved));
});

it.each([
  { kind: 'paired', saved: pairedCreds() },
  { kind: 'not yet paired', saved: validCreds() },
])('does not need to read other copies of usable credentials ($kind)', async ({ saved }) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  writeFileSync(join(dir, 'creds.json'), saved);
  for (const suffix of ['bak', 'tmp']) mkdirSync(join(dir, `creds.json.${suffix}`)); // cannot be read like a file
  await start(dir);
  expect(vi.mocked(makeWASocket).mock.lastCall![0].auth.creds).toMatchObject(pick(saved));
});

it.each([{ current: 'null' }, { current: validCreds() }, { current: undefined }])(
  'uses a paired backup when an interrupted save cannot be read ($current)',
  async ({ current }) => {
    const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
    const saved = pairedCreds();
    if (current) writeFileSync(join(dir, 'creds.json'), current);
    writeFileSync(join(dir, 'creds.json.bak'), saved);
    mkdirSync(join(dir, 'creds.json.tmp'));
    await start(dir);
    expect(vi.mocked(makeWASocket).mock.lastCall![0].auth.creds).toMatchObject(pick(saved));
  },
);

it('stops when the copy it cannot read may be the only paired one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  writeFileSync(join(dir, 'creds.json'), 'null');
  writeFileSync(join(dir, 'creds.json.bak'), validCreds());
  mkdirSync(join(dir, 'creds.json.tmp'));
  await expect(start(dir)).rejects.toThrow(/^cannot read .* \(EISDIR\)/);
  expect(readFileSync(join(dir, 'creds.json'), 'utf8')).toBe('null');
});

it('does not start over as a new device when the only copy of the credentials cannot be read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  mkdirSync(join(dir, 'creds.json.tmp'));
  await expect(start(dir)).rejects.toThrow(/^cannot read .* \(EISDIR\)/);
});

it('keeps files private where a default ACL overrides the umask', async ({ skip }) => {
  const parent = mkdtempSync(join(tmpdir(), 'auth-files-'));
  skip(!setDefaultAcl(parent), 'no ACL support');
  process.umask(0o077);
  mkdirSync(join(parent, 'other'));
  expect(mode(join(parent, 'other'))).toBe(0o755);

  await start(join(parent, 'auth'));
  await ensureOutboxDirWritable(join(parent, 'outbox'), []);
  openDb(join(parent, 'synced.db')).exec('CREATE TABLE t (x)').close();
  await writeHeartbeat(join(parent, 'health.json'), { daemon: 1, wa: null });
  expect(['auth', 'outbox', 'synced.db', 'health.json'].map((name) => mode(join(parent, name)))).toEqual([
    0o700, 0o700, 0o600, 0o600,
  ]);
});

it('keeps new login files private in a directory it cannot make private', async ({ skip }) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  chmodSync(dir, 0o755);
  skip(!setDefaultAcl(dir), 'no ACL support');
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(chmodSync).mockImplementation((path, value) => {
    if (path === dir) throw Object.assign(new Error('not the owner'), { code: 'EPERM' });
    actual.chmodSync(path, value);
  });
  try {
    const saveCreds = await start(dir);
    const { keys } = (vi.mocked(makeWASocket).mock.lastCall![0] as { auth: AuthenticationState }).auth;
    for (const names of [['creds.json'], ['creds.json', 'creds.json.bak']]) {
      saveCreds();
      await expect.poll(() => names.map((name) => mode(join(dir, name)))).toEqual(names.map(() => 0o600));
    }
    // The same key twice at once, and names Baileys changes. No permissions are set
    // after saving, so these are the ones the files were created with.
    const data = { session: { '1.0': Buffer.of(1) }, 'sender-key': { 'g@g.us::1::2': Buffer.of(1) }, 'app-state-sync-key': { 'a/b': {} } };
    await Promise.all([keys.set(data as never), keys.set(data as never)]);
    const saved = readdirSync(dir).filter((name) => name !== UPGRADE_MARKER);
    expect(saved).toHaveLength(8);
    expect(saved.filter((name) => mode(join(dir, name)) !== 0o600)).toEqual([]);
    expect(mode(dir)).toBe(0o755);
  } finally {
    vi.mocked(chmodSync).mockImplementation(actual.chmodSync);
  }
});

// Root can read everything.
describe.skipIf(process.getuid?.() === 0)('credentials it may not read', () => {
  it('uses a paired backup instead', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
    const backup = pairedCreds();
    writeFileSync(join(dir, 'creds.json'), pairedCreds());
    writeFileSync(join(dir, 'creds.json.bak'), backup);
    chmodSync(join(dir, 'creds.json'), 0);
    await start(dir);
    expect(vi.mocked(makeWASocket).mock.lastCall![0].auth.creds).toMatchObject(pick(backup));
    expect(existsSync(join(dir, 'creds.json.damaged'))).toBe(true);
  });

  it.each([{ backup: undefined }, { backup: validCreds() }])('changes nothing without one ($backup)', async ({ backup }) => {
    const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
    if (backup) writeFileSync(join(dir, 'creds.json.bak'), backup);
    for (const name of ['creds.json', 'session-1.0.json', 'sender-key-memory-1@g.us.json']) {
      writeFileSync(join(dir, name), '{}');
      chmodSync(join(dir, name), 0);
    }
    const before = readdirSync(dir);
    await expect(start(dir)).rejects.toThrow(/^cannot read creds\.json in .* \(EACCES\)/);
    expect(readdirSync(dir)).toEqual(before);
  });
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

it.each<{ step: string; block: (dir: string) => () => void }>([
  {
    step: 'removing old records',
    block: (dir) => {
      const record = join(dir, 'sender-key-memory-1@g.us.json');
      mkdirSync(record); // cannot be removed like a file
      return () => rmdirSync(record);
    },
  },
  {
    step: 'checking the keys',
    block: (dir) => {
      const key = join(dir, 'session-1.0.json');
      mkdirSync(key); // cannot be read like a file
      return () => rmdirSync(key);
    },
  },
  {
    step: 'finishing the conversion',
    block: (dir) => {
      const marker = join(dir, `${UPGRADE_MARKER}.tmp`);
      mkdirSync(marker); // cannot be written like a file
      return () => rmdirSync(marker);
    },
  },
])('does not connect when $step fails', async ({ block }) => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
  const unblock = block(dir);
  vi.mocked(makeWASocket).mockClear();
  await expect(start(dir)).rejects.toThrow(/^cannot prepare .* must be writable/);
  expect(makeWASocket).not.toHaveBeenCalled();

  unblock();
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

  it('processes a message whose confirmation was still being sent when the connection was lost', async () => {
    const actual = await vi.importActual<typeof import('@whiskeysockets/baileys')>('@whiskeysockets/baileys');
    const server = await silentWaServer();
    vi.mocked(makeWASocket).mockImplementationOnce((config) =>
      actual.default({ ...config, waWebSocketUrl: server.url, logger }),
    );
    const dir = mkdtempSync(join(tmpdir(), 'auth-files-'));
    writeFileSync(join(dir, 'creds.json'), pairedCreds());
    const received: unknown[] = [];
    await start(dir, (_, { key, message }) => void received.push([key.id, message?.conversation]));
    const sock = sockets().results.at(-1)!.value as ReturnType<typeof makeWASocket>;
    await expect.poll(() => sock.ws.isOpen).toBe(true);

    // A group member whose key we already have sends a message.
    const [group, author] = ['120363000000000000@g.us', '900000000002:3@lid'];
    const memory = addTransactionCapability({ get: async () => ({}), set: async () => {} }, logger, DEFAULT_CONNECTION_CONFIG.transactionOpts);
    const member = DEFAULT_CONNECTION_CONFIG.makeSignalRepository({ creds: initAuthCreds(), keys: memory }, logger);
    const plain = proto.Message.encode({ conversation: 'photo' }).finish();
    const sent = await member.encryptGroupMessage({ group, meId: author, data: Buffer.concat([plain, Buffer.of(1)]) });
    await sock.signalRepository.processSenderKeyDistributionMessage({
      item: { groupId: group, axolotlSenderKeyDistributionMessage: sent.senderKeyDistributionMessage },
      authorJid: author,
    });

    // The confirmation goes out, but the socket reports that only later.
    const { socket } = sock.ws as unknown as { socket: { send: (data: Uint8Array, done: (err?: Error) => void) => void } };
    const send = socket.send.bind(socket);
    const reports: (() => void)[] = [];
    socket.send = (data, done) => send(data, (err) => void reports.push(() => done(err)));
    sock.ws.emit('CB:message', {
      tag: 'message',
      attrs: { id: 'LATE', from: group, participant: author, addressing_mode: 'lid', type: 'text', t: '1700000000' },
      content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: sent.ciphertext }],
    });
    await expect.poll(() => reports.length).toBe(1);
    const closed = new Promise<void>((resolve) => {
      sock.ev.on('connection.update', ({ connection }) => void (connection === 'close' && resolve()));
    });
    server.close();
    await closed;
    await delay(150); // more than Baileys takes to hand over what it holds back
    expect(received).toEqual([]);
    reports[0]!();
    await expect.poll(() => received).toEqual([['LATE', 'photo']]);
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
    // A save blocks on this pipe until something reads from it.
    execFileSync('mkfifo', [`${path}.tmp`]);
    saveCreds();
    await delay(200); // more than the save takes to get there
    writeFileSync(path, 'null');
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
