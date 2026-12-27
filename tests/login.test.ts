import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import makeWASocket, {
  addTransactionCapability,
  DEFAULT_CONNECTION_CONFIG,
  initAuthCreds,
  proto,
  type AuthenticationState,
} from '@whiskeysockets/baileys';
import Database from 'better-sqlite3';
import pino from 'pino';
import { openDb } from '../src/sync/db.ts';
import { writeHeartbeat } from '../src/health/heartbeat.ts';
import { ensureOutboxDirWritable } from '../src/sync/staging.ts';
import { startWaClient, type WaClientOptions } from '../src/wa/client.ts';
import { openLogin } from '../src/wa/login.ts';
import { setDefaultAcl } from './helpers/defaultAcl.ts';
import { silentWaServer } from './helpers/silentWaServer.ts';

/** startWaClient with the real login database; only the network is faked. */
vi.mock('@whiskeysockets/baileys', async (importActual) => ({
  ...(await importActual<typeof import('@whiskeysockets/baileys')>()),
  default: vi.fn(() => ({ ev: Object.assign(new EventEmitter(), { flush: vi.fn(), process: vi.fn() }), ws: new EventEmitter(), end: vi.fn() })),
  fetchLatestBaileysVersion: vi.fn(async () => ({ version: [2, 3000, 0] })),
}));

const logger = pino({ level: 'silent' });
let umask: number;
beforeEach(() => {
  umask = process.umask(0o022);
  vi.mocked(makeWASocket).mockClear();
});
afterEach(() => {
  process.umask(umask);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const sockets = () => vi.mocked(makeWASocket).mock;
/** The login data the latest connection was given. */
const auth = () => (sockets().lastCall![0] as { auth: AuthenticationState }).auth;
const newDir = () => mkdtempSync(join(tmpdir(), 'login-'));
const mode = (path: string) => statSync(path).mode & 0o777;
const start = (authDir: string, onMessage: WaClientOptions['onMessage'] = () => {}) =>
  startWaClient({ authDir, syncFullHistory: false, logger, onMessage });

/** Save the login data of a linked device, as pairing does. */
async function pair(dir: string): Promise<number> {
  const { state, saveCreds, close } = await openLogin(dir, logger);
  state.creds.me = { id: '15550000001:2@s.whatsapp.net', lid: '900000000001:2@lid' };
  state.creds.account = proto.ADVSignedDeviceIdentity.create({
    details: Buffer.alloc(8, 1),
    accountSignatureKey: Buffer.alloc(32, 1),
    accountSignature: Buffer.alloc(64, 1),
    deviceSignature: Buffer.alloc(64, 1),
  });
  await saveCreds();
  close();
  return state.creds.registrationId;
}

it('keeps the login across restarts', async () => {
  const dir = join(newDir(), 'auth');
  const sock = await start(dir);
  const { creds, keys } = auth();
  creds.me = { id: '15550000001:2@s.whatsapp.net' };
  sock.ev.emit('creds.update', {});
  await keys.set({ session: { '1.0': Buffer.of(1) } });

  await start(dir);
  expect(auth().creds).not.toBe(creds);
  expect(auth().creds).toMatchObject({ registrationId: creds.registrationId, me: creds.me });
  expect(await auth().keys.get('session', ['1.0'])).toEqual({ '1.0': Buffer.of(1) });
});

it('makes saved login data survive a power loss', async () => {
  const pragma = vi.spyOn(Database.prototype, 'pragma');
  const { close } = await openLogin(newDir(), logger);
  const database = pragma.mock.contexts[0] as Database.Database;
  expect(database.pragma('synchronous', { simple: true })).toBe(2); // FULL
  close();
});

it('keeps login data private, also what an earlier version left readable', async () => {
  const dir = join(newDir(), 'auth');
  mkdirSync(dir);
  writeFileSync(join(dir, 'creds.json'), '{}');
  writeFileSync(join(dir, 'auth.db'), '');
  expect([mode(dir), mode(join(dir, 'auth.db'))]).toEqual([0o755, 0o644]);
  await start(dir);
  expect(readdirSync(dir).sort()).toEqual(['auth.db', 'auth.db-shm', 'auth.db-wal', 'creds.json']);
  expect(readdirSync(dir).filter((name) => mode(join(dir, name)) !== 0o600)).toEqual([]);
  expect(mode(dir)).toBe(0o700);
});

it('keeps files private where a default ACL overrides the umask', async ({ skip }) => {
  const parent = newDir();
  skip(!setDefaultAcl(parent), 'no ACL support');
  process.umask(0o077);
  mkdirSync(join(parent, 'other'));
  expect(mode(join(parent, 'other'))).toBe(0o755);

  await start(join(parent, 'auth'));
  await ensureOutboxDirWritable(join(parent, 'outbox'), []);
  openDb(join(parent, 'synced.db')).exec('CREATE TABLE t (x)').close();
  await writeHeartbeat(join(parent, 'health.json'), { daemon: 1, wa: null });
  expect(['auth', 'auth/auth.db', 'outbox', 'synced.db', 'health.json'].map((name) => mode(join(parent, name)))).toEqual([
    0o700, 0o600, 0o700, 0o600, 0o600,
  ]);
});

it('does not quote keys it cannot read, which Baileys would log', async () => {
  const dir = newDir();
  await start(dir);
  const { keys } = auth();
  await keys.set({ 'sender-key': { a: Buffer.from('secret') } });
  openDb(join(dir, 'auth.db')).exec(`UPDATE signal_keys SET value = 'c2VjcmV0"}'`).close();
  const err = await Promise.resolve(keys.get('sender-key', ['a'])).catch((e: unknown) => e);
  expect(err).toMatchObject({ message: expect.stringMatching(/^cannot read WhatsApp keys \(sender-key\) from .*auth\.db \(SyntaxError\)$/) });
  expect(inspect(err, { depth: null, showHidden: true })).not.toContain('c2V');
});

it.each([
  { damage: 'is not a database', content: 'c2VjcmV0'.repeat(200) },
  { damage: 'holds credentials cut short', sql: `UPDATE creds SET value = '{"noiseKey":"c2VjcmV0'` },
  { damage: 'holds no usable credentials', sql: `UPDATE creds SET value = 'null'` },
])('does not connect or start over when the login data $damage, without quoting it', async ({ content, sql }) => {
  const dir = newDir();
  const path = join(dir, 'auth.db');
  await pair(dir);
  if (content) writeFileSync(path, content);
  if (sql) openDb(path).exec(sql).close();
  const before = readFileSync(path);
  const err = await start(dir).catch((e: unknown) => e);
  expect(err).toMatchObject({ message: expect.stringMatching(/^cannot open the WhatsApp login data in .*auth\.db \(\w+\)$/) });
  // Everything a logger could print: message, stack, cause and other fields.
  expect(inspect(err, { depth: null, showHidden: true })).not.toContain('c2V');
  expect(makeWASocket).not.toHaveBeenCalled();
  expect(readFileSync(path)).toEqual(before);
});

// Root ignores permissions.
it.skipIf(process.getuid?.() === 0)('does not connect when nothing can be saved', async () => {
  const dir = newDir();
  await pair(dir);
  chmodSync(join(dir, 'auth.db'), 0o400);
  await expect(start(dir)).rejects.toThrow('SQLITE_READONLY');
  expect(makeWASocket).not.toHaveBeenCalled();
});

it('asks to pair again after an upgrade from Baileys 6, and leaves its login data for going back', async () => {
  const warnings = vi.spyOn(logger, 'warn');
  const asked = () => warnings.mock.calls.filter(([, text]) => /pair again/.test(String(text))).length;
  await start(newDir());
  expect(asked()).toBe(0); // a new installation

  const dir = newDir();
  writeFileSync(join(dir, 'creds.json'), '{"me":{"id":"15550000001:2@s.whatsapp.net"}}');
  await start(dir);
  expect(asked()).toBe(1);
  expect(auth().creds.me).toBeUndefined();
  expect(readFileSync(join(dir, 'creds.json'), 'utf8')).toBe('{"me":{"id":"15550000001:2@s.whatsapp.net"}}');

  const paired = newDir();
  await pair(paired);
  writeFileSync(join(paired, 'creds.json'), '{}');
  await start(paired);
  expect(asked()).toBe(1);
});

describe('reconnecting', () => {
  /** A connected client; `drop` ends its connection. */
  async function connected() {
    const dir = newDir();
    const id = await pair(dir);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sock = await start(dir);
    return { dir, id, keys: auth().keys, drop: () => void sock.ev.emit('connection.update', { connection: 'close' }) };
  }

  it('keeps trying while the login data is unusable', async () => {
    const errors = vi.spyOn(logger, 'error');
    const { dir, id, drop } = await connected();
    drop();
    const path = join(dir, 'auth.db');
    const good = readFileSync(path);
    writeFileSync(path, 'damaged'.repeat(200));
    for (const failures of [1, 2]) {
      await expect.poll(() => vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(10_000);
      await expect.poll(() => errors.mock.calls.length).toBe(failures);
    }
    expect(sockets().calls).toHaveLength(1);

    writeFileSync(path, good);
    await expect.poll(() => vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(20_000);
    await expect.poll(() => sockets().calls.length).toBe(2);
    expect(auth().creds.registrationId).toBe(id);
  });

  it('disconnects when the login data cannot be saved, until it can be again', async () => {
    const actual = await vi.importActual<typeof import('@whiskeysockets/baileys')>('@whiskeysockets/baileys');
    const server = await silentWaServer();
    vi.mocked(makeWASocket).mockImplementationOnce((config) =>
      actual.default({ ...config, waWebSocketUrl: server.url, logger }),
    );
    const errors = vi.spyOn(logger, 'error');
    const dir = newDir();
    const id = await pair(dir);
    await start(dir);
    const sock = sockets().results.at(-1)!.value as ReturnType<typeof makeWASocket>;
    await expect.poll(() => sock.ws.isOpen).toBe(true);

    const db = openDb(join(dir, 'auth.db'));
    db.exec(`CREATE TRIGGER full BEFORE INSERT ON creds BEGIN SELECT RAISE(ABORT, 'full'); END`);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closed = new Promise<void>((resolve) => {
      sock.ev.on('connection.update', ({ connection }) => void (connection === 'close' && resolve()));
    });
    sock.ev.emit('creds.update', {});
    await expect.poll(() => sock.ws.isOpen).toBe(false);
    server.close(); // it does not answer the goodbye
    await closed;
    expect(errors.mock.calls.map(([, text]) => text)).toEqual([expect.stringMatching(/^could not save the WhatsApp login data/)]);
    await expect.poll(() => vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5_000);
    await expect.poll(() => errors.mock.calls.length).toBe(2);
    expect(sockets().calls).toHaveLength(1);

    db.exec('DROP TRIGGER full').close();
    await expect.poll(() => vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(10_000);
    await expect.poll(() => sockets().calls.length).toBe(2);
    expect(auth().creds.registrationId).toBe(id);
  });

  it('processes messages Baileys was holding back when the connection was lost', async () => {
    const actual = await vi.importActual<typeof import('@whiskeysockets/baileys')>('@whiskeysockets/baileys');
    const server = await silentWaServer();
    vi.mocked(makeWASocket).mockImplementationOnce((config) =>
      actual.default({ ...config, waWebSocketUrl: server.url, logger }),
    );
    const received: unknown[] = [];
    await start(newDir(), (_, { key }) => void received.push(key.id));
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
    const dir = newDir();
    await pair(dir);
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
    const { keys, drop } = await connected();
    await keys.set({ session: { '1.0': Buffer.of(1) } });
    drop();
    vi.advanceTimersByTime(5_000);
    await expect.poll(() => sockets().calls.length).toBe(2);
    await auth().keys.set({ session: { '1.0': Buffer.of(2) } });
    await expect(keys.set({ session: { '1.0': Buffer.of(1) } })).rejects.toThrow('not open');
    expect(await auth().keys.get('session', ['1.0'])).toEqual({ '1.0': Buffer.of(2) });
  });
});
