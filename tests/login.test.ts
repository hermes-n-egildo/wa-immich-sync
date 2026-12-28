import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import makeWASocket, {
  addTransactionCapability,
  DEFAULT_CONNECTION_CONFIG,
  generateSignalPubKey,
  getNextPreKeys,
  initAuthCreds,
  proto,
  useSqliteAuthState,
  type AuthenticationState,
} from '@whiskeysockets/baileys';
import Database from 'better-sqlite3';
import pino from 'pino';
import { createWaLogger } from '../src/logger.ts';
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
const makeRepository = (state: AuthenticationState, log = logger) => DEFAULT_CONNECTION_CONFIG.makeSignalRepository({
  creds: state.creds,
  keys: addTransactionCapability(state.keys, log, DEFAULT_CONNECTION_CONFIG.transactionOpts),
}, log);
const peerBundle = (creds: AuthenticationState['creds']) => ({
  registrationId: creds.registrationId,
  identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
  signedPreKey: {
    keyId: creds.signedPreKey.keyId,
    publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
    signature: creds.signedPreKey.signature,
  },
});

/** Save the login data of a linked device, as pairing does. */
async function pair(dir: string): Promise<number> {
  const { state, saveCreds, close } = await useSqliteAuthState({ dbPath: join(dir, 'auth.db') });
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
  await openLogin(newDir(), logger, () => {});
  const database = pragma.mock.contexts.at(-1) as Database.Database;
  expect(database.pragma('synchronous', { simple: true })).toBe(2); // FULL
});

it('can send with the session records Baileys writes, including after reopening the login', async () => {
  const dir = newDir();
  const errors = vi.spyOn(logger, 'error');
  const failed = vi.fn();
  const login = await openLogin(dir, logger, failed);
  const sender = makeRepository(login.state);
  const peer = await openLogin(newDir(), logger, failed);
  const recipient = makeRepository(peer.state);
  const jid = '15550000002:1@s.whatsapp.net';
  await sender.injectE2ESession({
    jid,
    session: peerBundle(peer.state.creds),
  });
  for (const reopen of [false, true]) {
    const repo = reopen ? makeRepository((await openLogin(dir, logger, failed)).state) : sender;
    const data = Buffer.from('reaction');
    const sent = await repo.encryptMessage({ jid, data });
    const received = await recipient.decryptMessage({ jid: '15550000001:1@s.whatsapp.net', ...sent });
    expect(Buffer.from(received)).toEqual(data);
  }
  expect(errors).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
});

it('repairs a malformed JSON session without logging the peer address', async () => {
  const lines: string[] = [];
  const waLogger = createWaLogger({ write: (line: string) => { lines.push(line); } });
  const dir = newDir();
  const failed = vi.fn();
  const login = await openLogin(dir, logger, failed);
  const sender = makeRepository(login.state, waLogger);
  const peer = await openLogin(newDir(), logger, failed);
  const recipient = makeRepository(peer.state);
  const jid = '15550000002:1@s.whatsapp.net';
  const malformed = { _sessions: { broken: { registrationId: 1, currentRatchet: {}, indexInfo: { closed: -1 } } }, version: 'v1' };
  const db = openDb(join(dir, 'auth.db'));
  db.prepare('INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?)')
    .run('session', sender.jidToSignalProtocolAddress(jid), JSON.stringify(malformed));
  db.close();

  await sender.injectE2ESession({ jid, session: peerBundle(peer.state.creds) });
  const data = Buffer.from('reaction after repair');
  const sent = await sender.encryptMessage({ jid, data });
  const received = await recipient.decryptMessage({ jid: '15550000001:1@s.whatsapp.net', ...sent });
  expect(Buffer.from(received)).toEqual(data);
  expect(lines.some((line) => JSON.parse(line).msg === 'stored session is unreadable, treating it as absent')).toBe(true);
  expect(lines.join('')).not.toContain('15550000002');
  expect(failed).not.toHaveBeenCalled();
});

it('keeps login data private, also what an earlier version left readable', async () => {
  const dir = join(newDir(), 'auth');
  mkdirSync(dir);
  writeFileSync(join(dir, 'creds.json'), '{}');
  await pair(dir);
  expect([mode(dir), mode(join(dir, 'auth.db'))]).toEqual([0o755, 0o644]);
  await start(dir);
  expect(readdirSync(dir).sort()).toEqual(['auth.db', 'auth.db-shm', 'auth.db-wal', 'creds.json']);
  expect(readdirSync(dir).filter((name) => mode(join(dir, name)) !== 0o600)).toEqual([]);
  expect(mode(dir)).toBe(0o700);

  const damaged = newDir();
  chmodSync(damaged, 0o755);
  for (const name of ['creds.json', 'auth.db']) writeFileSync(join(damaged, name), '');
  await expect(start(damaged)).rejects.toThrow('cannot open');
  expect([mode(damaged), mode(join(damaged, 'creds.json'))]).toEqual([0o700, 0o600]);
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

it.each((['sender-key', 'session', 'identity-key'] as const).flatMap((type) => [
  { type, damage: 'cut short', sql: `value = 'c2VjcmV0"}'` },
  { type, damage: 'of the wrong form', sql: `value = replace(value, '"Buffer"', '"Cuffer"')` },
]))('ignores a $type that is $damage without quoting it, so that Baileys asks for a new one', async ({ type, sql }) => {
  const errors = vi.spyOn(logger, 'error');
  const dir = newDir();
  const sock = await start(dir);
  const { keys } = auth();
  await keys.set({ [type]: { a: Buffer.from('secret'), b: Buffer.from('good') } });
  openDb(join(dir, 'auth.db')).exec(`UPDATE signal_keys SET ${sql} WHERE id = 'a'`).close();
  expect(await keys.get(type, ['a', 'b'])).toEqual({ b: Buffer.from('good') });
  expect(errors.mock.calls).toEqual([[{ type }, 'ignoring a damaged WhatsApp key']]);
  expect(sock.end).not.toHaveBeenCalled();
});

it.each([
  { damage: 'is empty', content: '' },
  { damage: 'holds no credentials', sql: 'DELETE FROM creds' },
  { damage: 'holds no credentials Baileys would find', sql: `UPDATE creds SET key = '__cbeds__'` },
  { damage: 'is not a database', content: 'c2VjcmV0'.repeat(200) },
  { damage: 'holds credentials cut short', sql: `UPDATE creds SET value = '{"noiseKey":"c2VjcmV0'` },
  { damage: 'holds no usable credentials', sql: `UPDATE creds SET value = 'null'` },
])('does not connect or start over when the login data $damage, without quoting it', async ({ content, sql }) => {
  const dir = newDir();
  const path = join(dir, 'auth.db');
  await pair(dir);
  if (content !== undefined) writeFileSync(path, content);
  if (sql) openDb(path).exec(sql).close();
  const before = readFileSync(path);
  const err = await start(dir).catch((e: unknown) => e);
  expect(err).toMatchObject({ message: expect.stringMatching(/^cannot open the WhatsApp login data in .*auth\.db \(\w+\)$/) });
  // Everything a logger could print: message, stack, cause and other fields.
  expect(inspect(err, { depth: null, showHidden: true })).not.toContain('c2V');
  expect(makeWASocket).not.toHaveBeenCalled();
  if (content !== '') expect(readFileSync(path)).toEqual(before);
  await expect(start(dir)).rejects.toThrow('cannot open');
});

it.each(['pragma', 'exec', 'close'] as const)('can start after a first start that was interrupted (%s)', async (step) => {
  const dir = newDir();
  const run = Database.prototype[step] as (...args: unknown[]) => unknown;
  vi.spyOn(Database.prototype, step).mockImplementation(function (this: unknown, ...args: unknown[]) {
    run.apply(this, args);
    if (step !== 'exec' || String(args[0]).includes('CREATE TABLE')) throw Object.assign(new Error(), { code: 'STOPPED' });
    return undefined as never;
  });
  await expect(start(dir)).rejects.toThrow('STOPPED');
  expect(existsSync(join(dir, 'auth.db'))).toBe(false);
  vi.restoreAllMocks();
  writeFileSync(join(dir, 'auth.db.new'), 'cut short'.repeat(200));
  await start(dir);
  expect(makeWASocket).toHaveBeenCalledTimes(1);
  expect(readdirSync(dir).sort()).toEqual(['auth.db', 'auth.db-shm', 'auth.db-wal']);
});

it('starts over completely when only auth.db was deleted', async () => {
  const old = newDir();
  const sock = await start(old);
  auth().creds.me = { id: '15550000001:2@s.whatsapp.net' };
  sock.ev.emit('creds.update', {});
  const dir = newDir();
  copyFileSync(join(old, 'auth.db-wal'), join(dir, 'auth.db-wal'));
  await start(dir);
  expect(auth().creds.me).toBeUndefined();
});

it('does not offer pre-keys that were lost because the process stopped while making them', async () => {
  const dir = newDir();
  await start(dir);
  const { creds, keys } = auth();
  const { update } = await getNextPreKeys({ creds, keys: { ...keys, set: () => {} } }, 5);
  creds.nextPreKeyId = update.nextPreKeyId!; // saved first
  sockets().results[0]!.value.ev.emit('creds.update', {});

  await start(dir);
  expect(auth().creds.nextPreKeyId).toBe(6);
  const next = await getNextPreKeys(auth() as Parameters<typeof getNextPreKeys>[0], 5);
  expect(Object.keys(next.preKeys)).toEqual(['6', '7', '8', '9', '10']);

  // Those are complete, so they are offered again until WhatsApp has them.
  auth().creds.nextPreKeyId = next.update.nextPreKeyId!;
  sockets().results[1]!.value.ev.emit('creds.update', {});
  await start(dir);
  expect(auth().creds).toMatchObject({ firstUnuploadedPreKeyId: 6, nextPreKeyId: 11 });
});

it('does not offer a damaged pre-key', async () => {
  const dir = newDir();
  const sock = await start(dir);
  const { creds, keys } = auth();
  const { update } = await getNextPreKeys(auth() as Parameters<typeof getNextPreKeys>[0], 5);
  creds.nextPreKeyId = update.nextPreKeyId!;
  sock.ev.emit('creds.update', {});
  expect(Object.keys(await keys.get('pre-key', ['1', '2', '3', '4', '5']))).toHaveLength(5);
  openDb(join(dir, 'auth.db')).exec(`UPDATE signal_keys SET value = replace(value, 'public', 'qublic') WHERE id = '3'`).close();
  await start(dir);
  const next = await getNextPreKeys(auth() as Parameters<typeof getNextPreKeys>[0], 5);
  expect(Object.keys(next.preKeys)).toEqual(['6', '7', '8', '9', '10']);
});

it('can save keys while they are being listed', async () => {
  await start(newDir());
  const { keys } = auth();
  await keys.set({ session: { '1.0': Buffer.of(1), '2.0': Buffer.of(1) } });
  const listed: string[] = [];
  for await (const id of keys.listIds!('session')) {
    listed.push(id);
    await keys.set({ session: { '3.0': Buffer.of(1) } });
  }
  expect(listed).toEqual(['1.0', '2.0']);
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
    const db = openDb(join(dir, 'auth.db'));
    db.exec('ALTER TABLE creds RENAME TO unavailable; CREATE TABLE creds (key, value)');
    for (const failures of [1, 2]) {
      await expect.poll(() => vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(10_000);
      await expect.poll(() => errors.mock.calls.length).toBe(failures);
    }
    expect(sockets().calls).toHaveLength(1);

    db.exec('DROP TABLE creds; ALTER TABLE unavailable RENAME TO creds').close();
    await expect.poll(() => vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(20_000);
    await expect.poll(() => sockets().calls.length).toBe(2);
    expect(auth().creds.registrationId).toBe(id);
  });

  it('does not start over when the login data disappears, and uses it once it is back', async () => {
    const errors = vi.spyOn(logger, 'error');
    const { dir, id, keys, drop } = await connected();
    renameSync(dir, `${dir}-away`);
    mkdirSync(dir);
    await expect(keys.set({ session: { '1.0': Buffer.of(1) } })).rejects.toThrow('ENOENT');
    expect((sockets().results[0]!.value as ReturnType<typeof makeWASocket>).end).toHaveBeenCalledTimes(1);
    drop();
    await expect.poll(() => vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(10_000);
    await expect.poll(() => errors.mock.calls.length).toBe(2);
    expect(readdirSync(dir)).toEqual([]);

    rmSync(dir, { recursive: true });
    renameSync(`${dir}-away`, dir);
    await expect.poll(() => vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(20_000);
    await expect.poll(() => sockets().calls.length).toBe(2);
    expect(auth().creds.registrationId).toBe(id);
  });

  it.each([
    {
      what: 'saved',
      fault: `CREATE TRIGGER IF NOT EXISTS full BEFORE INSERT ON signal_keys BEGIN SELECT RAISE(ABORT, 'full'); END`,
      use: () => auth().keys.set({ session: { '1.0': Buffer.of(1) } }),
    },
    { what: 'read', fault: 'DROP TABLE signal_keys', use: () => auth().keys.get('session', ['1.0']) },
    {
      what: 'listed',
      fault: 'DROP TABLE signal_keys',
      use: async () => {
        for await (const _ of auth().keys.listIds!('session'));
      },
    },
  ])('disconnects when keys cannot be $what, and waits longer each time', async ({ fault, use }) => {
    const dir = newDir();
    await pair(dir);
    const attempts: number[] = [];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await startWaClient({
      authDir: dir,
      syncFullHistory: false,
      logger,
      onMessage: () => {},
      onReconnectScheduled: ({ attempt }) => void attempts.push(attempt),
    });
    for (const connection of [1, 2, 3]) {
      await expect.poll(() => sockets().results.length).toBe(connection);
      const { ev, end } = sockets().results.at(-1)!.value as Awaited<ReturnType<typeof start>>;
      ev.emit('connection.update', { connection: 'open' });
      openDb(join(dir, 'auth.db')).exec(fault).close();
      for (const _ of [1, 2]) await expect(use()).rejects.toThrow(/^cannot read or save .* \(SQLITE_\w+\)$/);
      expect(end).toHaveBeenCalledTimes(1);
      ev.emit('connection.update', { connection: 'close' });
      vi.advanceTimersByTime(20_000);
    }
    expect(attempts).toEqual([1, 2, 3]);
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
    expect(errors.mock.calls.map(([, text]) => text)).toEqual([expect.stringMatching(/^disconnecting from WhatsApp until its login data/)]);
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
    // One more becomes ready as soon as the connection has ended.
    const { flush } = sock.ev;
    sock.ev.flush = () => {
      queueMicrotask(() => sock.ev.emit('messages.upsert', { type: 'append', messages: [{ key: { id: 'C' } }] }));
      return flush();
    };
    await sock.end(new Error('connection lost'));
    server.close();
    await expect.poll(() => [...received].sort()).toEqual(['A', 'B', 'C']);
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

  it('ignores keys from the old connection, which could be older than the new ones', async () => {
    const { keys, drop } = await connected();
    drop();
    await keys.set({ session: { '1.0': Buffer.of(1) } }); // still in use
    vi.advanceTimersByTime(5_000);
    await expect.poll(() => sockets().calls.length).toBe(2);
    expect(await auth().keys.get('session', ['1.0'])).toEqual({ '1.0': Buffer.of(1) });
    await auth().keys.set({ session: { '1.0': Buffer.of(2) } });
    await keys.set({ session: { '1.0': Buffer.of(1) } });
    expect(await auth().keys.get('session', ['1.0'])).toEqual({ '1.0': Buffer.of(2) });
  });

  it('processes history that finished downloading after the connection was replaced', async () => {
    const actual = await vi.importActual<typeof import('@whiskeysockets/baileys')>('@whiskeysockets/baileys');
    const server = await silentWaServer();
    vi.mocked(makeWASocket).mockImplementationOnce((config) =>
      actual.default({ ...config, waWebSocketUrl: server.url, logger }),
    );
    const dir = newDir();
    await pair(dir);
    const received: unknown[] = [];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await startWaClient({
      authDir: dir,
      syncFullHistory: true,
      logger,
      onMessage: () => {},
      onHistory: (_, messages) => void received.push(...messages.map(({ key }) => key.id)),
    });
    const sock = sockets().results.at(-1)!.value as ReturnType<typeof makeWASocket>;
    await expect.poll(() => sock.ws.isOpen).toBe(true);
    server.close();
    // Baileys has timers of its own.
    await expect.poll(() => (vi.advanceTimersByTime(1_000), sockets().calls.length)).toBe(2);

    // The chats carry tokens that Baileys stores before it hands over the messages.
    const group = '120363000000000000@g.us';
    const token = { tcToken: Buffer.of(1), tcTokenTimestamp: 1_700_000_000 };
    const history = proto.HistorySync.encode({
      syncType: proto.HistorySync.HistorySyncType.RECENT,
      phoneNumberToLidMappings: [{ pnJid: '15550000003@s.whatsapp.net', lidJid: '900000000003@lid' }],
      conversations: [
        { id: '900000000002@lid', ...token },
        { id: '15550000003@s.whatsapp.net', ...token },
        { id: group, messages: [{ message: { key: { remoteJid: group, id: 'OLD' }, message: { imageMessage: {} } } }] },
      ],
    }).finish();
    await sock.upsertMessage(
      proto.WebMessageInfo.fromObject({
        key: { remoteJid: '15550000001@s.whatsapp.net', fromMe: true, id: 'H' },
        message: {
          protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
            historySyncNotification: {
              syncType: proto.HistorySync.HistorySyncType.RECENT,
              initialHistBootstrapInlinePayload: deflateSync(history),
            },
          },
        },
      }) as Parameters<typeof sock.upsertMessage>[0],
      'append',
    );
    await expect.poll(() => (vi.advanceTimersByTime(1_000), received)).toEqual(['OLD']);
  });
});
