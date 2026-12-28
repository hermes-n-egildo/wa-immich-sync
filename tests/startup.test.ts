import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aesEncryptGCM, downloadMediaMessage, hkdf, proto, type BaileysEventMap, type WAMessage } from '@whiskeysockets/baileys';
import { openDb } from '../src/sync/db.ts';

/** The whole daemon, as `npm start` runs it; only WhatsApp is faked, and Immich is unreachable. */
const { makeWASocket, recovery } = vi.hoisted(() => ({ makeWASocket: vi.fn(), recovery: { real: false } }));
vi.mock('@whiskeysockets/baileys', async (importActual) => ({
  ...(await importActual<typeof import('@whiskeysockets/baileys')>()),
  default: makeWASocket,
  downloadMediaMessage: vi.fn(async () => Buffer.from('photo')),
  fetchLatestBaileysVersion: vi.fn(async () => ({ version: [2, 3000, 0] })),
}));
// Exercise routing through real daemon startup; the bounded protocol response
// wait itself is covered separately against Baileys' helpers.
vi.mock('../src/wa/mediaReupload.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/wa/mediaReupload.ts')>();
  return {
    requestMediaReupload: (...args: Parameters<typeof actual.requestMediaReupload>) => {
      if (recovery.real) return actual.requestMediaReupload(...args);
      const [sock, m, signal] = args;
      signal.throwIfAborted();
      return (sock as unknown as { updateMediaMessage: (m: WAMessage) => Promise<WAMessage> }).updateMediaMessage(m);
    },
  };
});

const GROUP = '120363000000000000@g.us';

/** Sockets in the order the daemon opened them, each answering group queries with `groups`. */
function fakeSockets(groups: (() => Promise<object>)[]) {
  const sockets: {
    ev: EventEmitter;
    deliver: (events: Partial<BaileysEventMap>) => void;
    updateMediaMessage: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
    sendNode: ReturnType<typeof vi.fn>;
  }[] = [];
  const groupFetchAllParticipating = vi.fn(async () => groups.shift()!());
  makeWASocket.mockImplementation(() => {
    const entry = { deliver: () => {}, updateMediaMessage: vi.fn(), sendMessage: vi.fn(async () => undefined), sendNode: vi.fn(async () => {}) } as unknown as (typeof sockets)[number];
    const process = (handler: typeof entry.deliver) => void (entry.deliver = handler);
    entry.ev = Object.assign(new EventEmitter(), { flush: () => {}, process });
    sockets.push(entry);
    const ws = Object.assign(new EventEmitter(), { isOpen: true });
    entry.ev.on('connection.update', ({ connection }) => (ws.isOpen = connection !== 'close'));
    return { ev: entry.ev, ws, end: () => {}, groupFetchAllParticipating, updateMediaMessage: entry.updateMediaMessage, sendMessage: entry.sendMessage, sendNode: entry.sendNode, authState: { creds: { me: { id: '15550000001:2@s.whatsapp.net' } } }, getMediaHost: () => 'mmg.whatsapp.net', fetchMessageHistory: vi.fn(async () => undefined) };
  });
  return { sockets, groupFetchAllParticipating };
}

let umask: number;
let signalListeners: Map<'SIGINT' | 'SIGTERM', Set<Function>>;
let directories: string[];
beforeEach(() => {
  umask = process.umask();
  recovery.real = false;
  directories = [];
  signalListeners = new Map((['SIGINT', 'SIGTERM'] as const).map((signal) => [signal, new Set(process.listeners(signal))]));
  vi.resetModules();
  vi.mocked(downloadMediaMessage).mockReset().mockResolvedValue(Buffer.from('photo'));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  process.umask(umask);
  for (const [signal, before] of signalListeners) {
    for (const listener of process.listeners(signal)) {
      if (!before.has(listener)) process.removeListener(signal, listener as () => void);
    }
  }
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const dir of directories) rmSync(dir, { recursive: true, force: true });
});

/** Start the daemon and return a database connection to look at its queue. */
async function startDaemon(overrides: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'startup-'));
  directories.push(dir);
  const env = {
    WHITELIST_GROUPS: 'Daycare',
    BACKFILL: 'false',
    IMMICH_URL: 'http://127.0.0.1:1',
    IMMICH_API_KEY: 'test',
    WA_AUTH_DIR: join(dir, 'auth'),
    DEDUP_DB: join(dir, 'synced.db'),
    OUTBOX_DIR: join(dir, 'outbox'),
    HEALTH_FILE: join(dir, 'health.json'),
    LOG_LEVEL: 'silent',
    ...overrides,
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  await import('../src/index.ts');
  const db = openDb(env.DEDUP_DB);
  const queued = () => db.prepare('SELECT message_id FROM outbox ORDER BY message_id').pluck().all();
  return { db, queued };
}

/** A photo as WhatsApp delivers it after a time offline. */
const photo = (id: string, group = GROUP) => {
  const key = { remoteJid: group, id, participant: '900000000002@lid' };
  const messages = [{ key, message: { imageMessage: {} }, messageTimestamp: 1_700_000_000 }];
  return { 'messages.upsert': { type: 'append', messages } } as unknown as BaileysEventMap;
};
const group = (id: string, subject: string) => ({ [id]: { id, subject } });
const pass = (ms: number) => vi.advanceTimersByTime(ms);

it.each([{ then: 'the connection is lost', reconnect: true }, { then: 'WhatsApp answers later', reconnect: false }])(
  'keeps a photo received before the groups are known when the first query fails and $then',
  async ({ reconnect }) => {
    let fail!: (err: Error) => void;
    const { sockets, groupFetchAllParticipating } = fakeSockets([
      () => new Promise((_, reject) => (fail = reject)),
      async () => group(GROUP, 'Daycare'),
    ]);
    const { db, queued } = await startDaemon();
    await expect.poll(() => sockets.length).toBe(1);

    const [first] = sockets;
    first!.ev.emit('connection.update', { connection: 'open' });
    first!.deliver(photo('EARLY'));
    if (reconnect) first!.ev.emit('connection.update', { connection: 'close' });
    fail(new Error('Connection Closed'));

    if (reconnect) {
      await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
      expect(queued()).toEqual([]);
      sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    }
    await expect.poll(() => (pass(5_000), queued())).toEqual([`${GROUP}:EARLY`]);
    expect(groupFetchAllParticipating).toHaveBeenCalledTimes(2);
    db.close();
  },
);

it('after a reconnect, keeps a photo from a group joined while offline, and does not hold up others', async () => {
  const JOINED = '120363000000000001@g.us';
  let answer!: (groups: object) => void;
  const { sockets } = fakeSockets([
    async () => group(GROUP, 'Daycare'),
    () => new Promise((resolve) => (answer = resolve)),
  ]);
  const { db, queued } = await startDaemon();
  await expect.poll(() => sockets.length).toBe(1);
  sockets[0]!.ev.emit('connection.update', { connection: 'open' });
  sockets[0]!.deliver(photo('A'));
  await expect.poll(queued).toEqual([`${GROUP}:A`]);

  sockets[0]!.ev.emit('connection.update', { connection: 'close' });
  await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
  sockets[1]!.ev.emit('connection.update', { connection: 'open' });
  sockets[1]!.deliver(photo('B', JOINED));
  sockets[1]!.deliver(photo('C'));
  await expect.poll(queued).toEqual([`${GROUP}:A`, `${GROUP}:C`]);

  answer({ ...group(GROUP, 'Daycare'), ...group(JOINED, 'Daycare') });
  await expect.poll(queued).toEqual([`${GROUP}:A`, `${GROUP}:C`, `${JOINED}:B`]);
  db.close();
});

it('does not judge a photo by a group list that an older connection gets late', async () => {
  const JOINED = '120363000000000001@g.us';
  const answers: ((groups: object) => void)[] = [];
  const query = () => new Promise<object>((resolve) => answers.push(resolve));
  const { sockets } = fakeSockets([query, query]);
  const { db, queued } = await startDaemon();
  await expect.poll(() => sockets.length).toBe(1);
  sockets[0]!.ev.emit('connection.update', { connection: 'open' });
  sockets[0]!.ev.emit('connection.update', { connection: 'close' });
  await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
  sockets[1]!.ev.emit('connection.update', { connection: 'open' });
  await expect.poll(() => answers.length).toBe(2);
  sockets[1]!.deliver(photo('B', JOINED));

  answers[0]!(group(GROUP, 'Daycare'));
  await new Promise((resolve) => setImmediate(resolve));
  answers[1]!({ ...group(GROUP, 'Daycare'), ...group(JOINED, 'Daycare') });
  await expect.poll(queued).toEqual([`${JOINED}:B`]);
  db.close();
});

it('has expired media uploaded again through the next connection when the first is lost', async () => {
  const query = async () => group(GROUP, 'Daycare');
  const { sockets } = fakeSockets([query, query]);
  const { db, queued } = await startDaemon();
  await expect.poll(() => sockets.length).toBe(1);
  sockets[0]!.ev.emit('connection.update', { connection: 'open' });
  sockets[0]!.deliver(photo('A'));
  await expect.poll(queued).toEqual([`${GROUP}:A`]);

  vi.mocked(downloadMediaMessage).mockImplementationOnce((async (m, _type, _options, ctx) => {
    await ctx!.reuploadRequest(m);
    return Buffer.from('expired photo');
  }) as typeof downloadMediaMessage);
  sockets[0]!.ev.emit('connection.update', { connection: 'close' });
  sockets[0]!.deliver(photo('B'));
  await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
  expect(queued()).toEqual([`${GROUP}:A`]);
  sockets[1]!.ev.emit('connection.update', { connection: 'open' });
  await expect.poll(queued).toEqual([`${GROUP}:A`, `${GROUP}:B`]);
  expect(sockets.map(({ updateMediaMessage }) => updateMediaMessage.mock.calls.length)).toEqual([0, 1]);
  db.close();
});

it('drains an old mixed batch against the current resolved groups without a third connection', async () => {
  const { sockets } = fakeSockets([
    () => new Promise(() => {}),
    async () => group(GROUP, 'Daycare'),
  ]);
  const { db, queued } = await startDaemon();
  await expect.poll(() => sockets.length).toBe(1);
  sockets[0]!.ev.emit('connection.update', { connection: 'open' });
  const messages = ['A', 'UNRELATED', 'B'].flatMap((id) =>
    photo(id, id === 'UNRELATED' ? '120363000000000009@g.us' : GROUP)['messages.upsert'].messages,
  );
  sockets[0]!.deliver({ 'messages.upsert': { type: 'append', messages } });
  sockets[0]!.ev.emit('connection.update', { connection: 'close' });
  await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
  sockets[1]!.ev.emit('connection.update', { connection: 'open' });
  await expect.poll(queued).toEqual([`${GROUP}:A`, `${GROUP}:B`]);
  expect(sockets).toHaveLength(2);
  db.close();
});

it('uses an open replacement connection for authorized expired media before its group lookup completes', async () => {
  const { sockets } = fakeSockets([
    async () => group(GROUP, 'Daycare'),
    () => new Promise(() => {}),
  ]);
  const { db, queued } = await startDaemon();
  await expect.poll(() => sockets.length).toBe(1);
  sockets[0]!.ev.emit('connection.update', { connection: 'open' });
  sockets[0]!.deliver(photo('A'));
  await expect.poll(queued).toEqual([`${GROUP}:A`]);
  vi.mocked(downloadMediaMessage).mockImplementationOnce((async (m, _type, _options, ctx) => {
    await ctx!.reuploadRequest(m);
    return Buffer.from('expired photo');
  }) as typeof downloadMediaMessage);
  sockets[0]!.ev.emit('connection.update', { connection: 'close' });
  sockets[0]!.deliver(photo('B'));
  await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
  sockets[1]!.ev.emit('connection.update', { connection: 'open' });
  await expect.poll(() => sockets[1]!.updateMediaMessage.mock.calls.length).toBe(1);
  await expect.poll(queued).toEqual([`${GROUP}:A`, `${GROUP}:B`]);
  db.close();
});

it('never dispatches an expired request when the connection opens after its deadline', async () => {
  const query = async () => group(GROUP, 'Daycare');
  const { sockets } = fakeSockets([query, query]);
  const { db, queued } = await startDaemon();
  await expect.poll(() => sockets.length).toBe(1);
  sockets[0]!.ev.emit('connection.update', { connection: 'open' });
  sockets[0]!.deliver(photo('A'));
  await expect.poll(queued).toEqual([`${GROUP}:A`]);
  const reupload = vi.fn(async (m, _type, _options, ctx) => {
    await ctx.reuploadRequest(m);
    return Buffer.from('expired photo');
  });
  vi.mocked(downloadMediaMessage).mockImplementation(reupload as typeof downloadMediaMessage);
  sockets[0]!.ev.emit('connection.update', { connection: 'close' });
  sockets[0]!.deliver(photo('B'));
  await expect.poll(() => reupload.mock.calls.length).toBe(1);
  await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
  await vi.advanceTimersByTimeAsync(61_000);
  expect(sockets.flatMap(({ updateMediaMessage }) => updateMediaMessage.mock.calls)).toEqual([]);
  sockets[1]!.ev.emit('connection.update', { connection: 'open' });
  await new Promise((resolve) => setImmediate(resolve));
  expect(sockets.flatMap(({ updateMediaMessage }) => updateMediaMessage.mock.calls)).toEqual([]);
  expect(queued()).toEqual([`${GROUP}:A`]);
  db.close();
});

it('retains an unknown group photo flushed after the old socket closes', async () => {
  const JOINED = '120363000000000001@g.us';
  const { sockets } = fakeSockets([
    async () => group(GROUP, 'Daycare'),
    async () => ({ ...group(GROUP, 'Daycare'), ...group(JOINED, 'Daycare') }),
  ]);
  const { db, queued } = await startDaemon();
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    sockets[0]!.deliver(photo('A'));
    await expect.poll(queued).toEqual([`${GROUP}:A`]);
    sockets[0]!.ev.emit('connection.update', { connection: 'close' });
    sockets[0]!.deliver(photo('FLUSHED', JOINED));
    await new Promise((resolve) => setImmediate(resolve));
    await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
    sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    await expect.poll(queued).toEqual([`${GROUP}:A`, `${JOINED}:FLUSHED`]);
  } finally {
    db.close();
  }
});

it.each([true, false])('does not recover or capture media after its group is excluded (expired: %s)', async (expired) => {
  const LIVE = '120363000000000002@g.us';
  let answer!: (groups: object) => void;
  let finishDownload!: () => void;
  const { sockets } = fakeSockets([
    async () => group(GROUP, 'Daycare'),
    () => new Promise((resolve) => (answer = resolve)),
  ]);
  const { db, queued } = await startDaemon();
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    sockets[0]!.deliver(photo('A'));
    await expect.poll(queued).toEqual([`${GROUP}:A`]);
    vi.mocked(downloadMediaMessage).mockImplementationOnce((async (m, _type, _options, ctx) => {
      await new Promise<void>((resolve) => { finishDownload = resolve; });
      if (expired) await ctx!.reuploadRequest(m);
      return Buffer.from('photo');
    }) as typeof downloadMediaMessage);
    sockets[0]!.ev.emit('connection.update', { connection: 'close' });
    await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
    sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    sockets[1]!.deliver({ 'messages.upsert': { type: 'append', messages: [
      ...photo('EXCLUDED')['messages.upsert'].messages,
      ...photo('AFTER', LIVE)['messages.upsert'].messages,
    ] } });
    await expect.poll(() => typeof finishDownload).toBe('function');
    answer({ ...group(GROUP, 'Private'), ...group(LIVE, 'Daycare') });
    sockets[1]!.deliver(photo('CONTROL', LIVE));
    await expect.poll(queued).toContain(`${LIVE}:CONTROL`);
    finishDownload();
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(8_000);
    await expect.poll(queued).toContain(`${LIVE}:AFTER`);
    expect(sockets[1]!.updateMediaMessage).not.toHaveBeenCalled();
    expect(queued()).toEqual([`${GROUP}:A`, `${LIVE}:AFTER`, `${LIVE}:CONTROL`]);
  } finally {
    db.close();
  }
});

it('rechecks group readiness for each history photo after a mid-batch reconnect', async () => {
  const JOINED = '120363000000000001@g.us';
  let answer!: (groups: object) => void;
  let finish!: () => void;
  const { sockets } = fakeSockets([
    async () => group(GROUP, 'Daycare'),
    () => new Promise((resolve) => { answer = resolve; }),
  ]);
  const { db, queued } = await startDaemon({ BACKFILL: 'true' });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    vi.mocked(downloadMediaMessage).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(Buffer.from('photo'));
    }));
    sockets[0]!.deliver({ 'messaging-history.set': { messages: [
      ...photo('A')['messages.upsert'].messages,
      ...photo('B', JOINED)['messages.upsert'].messages,
    ] } } as BaileysEventMap);
    await expect.poll(() => typeof finish).toBe('function');
    sockets[0]!.ev.emit('connection.update', { connection: 'close' });
    await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
    sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    finish();
    await expect.poll(queued).toEqual([`${GROUP}:A`]);
    answer({ ...group(GROUP, 'Daycare'), ...group(JOINED, 'Daycare') });
    await expect.poll(queued).toEqual([`${GROUP}:A`, `${JOINED}:B`]);
  } finally { db.close(); }
});

it('imports an exact-JID backfill ZIP and following cached photo while name lookup is pending', async () => {
  const ZIP = '120363000000000003@g.us';
  const { sockets } = fakeSockets([async () => group(GROUP, 'Daycare'), () => new Promise(() => {})]);
  const { db, queued } = await startDaemon({ BACKFILL_GROUP_JID: ZIP });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    sockets[0]!.deliver(photo('A'));
    await expect.poll(queued).toEqual([`${GROUP}:A`]);
    sockets[0]!.ev.emit('connection.update', { connection: 'close' });
    await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
    sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    const zip = new AdmZip();
    zip.addFile('IMG-20240101-WA0001.jpg', Buffer.from('jpeg'));
    vi.mocked(downloadMediaMessage).mockResolvedValueOnce(zip.toBuffer());
    sockets[1]!.deliver({ 'messages.upsert': { type: 'append', messages: [
      { key: { remoteJid: ZIP, id: 'ZIP' }, message: { documentMessage: { fileName: 'export.zip', mimetype: 'application/zip' } } },
      ...photo('B')['messages.upsert'].messages,
    ] } } as BaileysEventMap);
    await expect.poll(queued).toContain(`${GROUP}:B`);
    expect(queued()).toHaveLength(3);
    expect(sockets[1]!.sendMessage).toHaveBeenCalledOnce();
  } finally { db.close(); }
});

it('preserves the resolved album for a captionless ZIP downloaded during the first lookup', async () => {
  const ZIP = '120363000000000003@g.us';
  let answer!: (groups: object) => void;
  const { sockets } = fakeSockets([() => new Promise((resolve) => { answer = resolve; })]);
  const { db } = await startDaemon({ BACKFILL_GROUP_JID: ZIP, SINGLE_ALBUM_NAME: '' });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    const zip = new AdmZip();
    zip.addFile('IMG-20240101-WA0001.jpg', Buffer.from('jpeg'));
    vi.mocked(downloadMediaMessage).mockResolvedValueOnce(zip.toBuffer());
    sockets[0]!.deliver({ 'messages.upsert': { type: 'append', messages: [
      { key: { remoteJid: ZIP, id: 'ZIP' }, message: { documentMessage: { fileName: 'export.zip', mimetype: 'application/zip' } } },
    ] } } as BaileysEventMap);
    await expect.poll(() => vi.mocked(downloadMediaMessage).mock.calls.length).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM outbox').get()).toEqual({ n: 0 });
    answer(group(GROUP, 'Daycare'));
    await expect.poll(() => db.prepare('SELECT album_name FROM outbox').pluck().all()).toEqual(['Daycare']);
    await expect.poll(() => sockets[0]!.sendMessage.mock.calls.length).toBe(1);
  } finally { db.close(); }
});

it('does not give normal photos the separately configured ZIP recovery exception', async () => {
  let answer!: (groups: object) => void;
  let expire!: () => void;
  const { sockets } = fakeSockets([async () => group(GROUP, 'Daycare'), () => new Promise((resolve) => { answer = resolve; })]);
  const { db, queued } = await startDaemon({ BACKFILL_GROUP_JID: GROUP });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    sockets[0]!.deliver(photo('A'));
    await expect.poll(queued).toEqual([`${GROUP}:A`]);
    vi.mocked(downloadMediaMessage).mockImplementationOnce((async (m, _type, _options, ctx) => {
      await new Promise<void>((resolve) => { expire = resolve; });
      await ctx!.reuploadRequest(m);
      return Buffer.from('photo');
    }) as typeof downloadMediaMessage);
    sockets[0]!.ev.emit('connection.update', { connection: 'close' });
    await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
    sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    sockets[1]!.deliver(photo('EXCLUDED'));
    await expect.poll(() => typeof expire).toBe('function');
    answer(group(GROUP, 'Private'));
    await new Promise((resolve) => setImmediate(resolve));
    expire();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sockets[1]!.updateMediaMessage).not.toHaveBeenCalled();
    expect(queued()).toEqual([`${GROUP}:A`]);
  } finally { db.close(); }
});

it('aborts a pending phone recovery when the replacement lookup excludes its group', async () => {
  let answer!: (groups: object) => void;
  let phone!: () => void;
  let afterPhone = false;
  let signal: AbortSignal | null | undefined;
  const { sockets } = fakeSockets([async () => group(GROUP, 'Daycare'), () => new Promise((resolve) => { answer = resolve; })]);
  const { db, queued } = await startDaemon();
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    sockets[0]!.deliver(photo('A'));
    await expect.poll(queued).toEqual([`${GROUP}:A`]);
    vi.mocked(downloadMediaMessage).mockImplementationOnce((async (m, _type, options, ctx) => {
      signal = options.options?.signal;
      await ctx!.reuploadRequest(m);
      afterPhone = true;
      return Buffer.from('photo');
    }) as typeof downloadMediaMessage);
    sockets[0]!.ev.emit('connection.update', { connection: 'close' });
    await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
    sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    sockets[1]!.updateMediaMessage.mockImplementation(() => new Promise((resolve) => { phone = () => resolve(photo('B')['messages.upsert'].messages[0]); }));
    sockets[1]!.deliver(photo('B'));
    await expect.poll(() => typeof phone).toBe('function');
    answer(group(GROUP, 'Private'));
    await expect.poll(() => signal?.aborted).toBe(true);
    phone();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(afterPhone).toBe(false);
    expect(queued()).toEqual([`${GROUP}:A`]);
  } finally { db.close(); }
});

it('checks elapsed recovery time after a socket wait before its timer callback can run', async () => {
  const query = async () => group(GROUP, 'Daycare');
  const { sockets } = fakeSockets([query, query]);
  const { db, queued } = await startDaemon();
  let clock: ReturnType<typeof vi.spyOn> | undefined;
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    sockets[0]!.deliver(photo('A'));
    await expect.poll(queued).toEqual([`${GROUP}:A`]);
    clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    vi.mocked(downloadMediaMessage).mockImplementationOnce((async (m, _type, _options, ctx) => {
      await ctx!.reuploadRequest(m);
      return Buffer.from('photo');
    }) as typeof downloadMediaMessage);
    sockets[0]!.ev.emit('connection.update', { connection: 'close' });
    sockets[0]!.deliver(photo('B'));
    await expect.poll(() => vi.mocked(downloadMediaMessage).mock.calls.length).toBe(2);
    await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
    clock.mockReturnValue(60_001);
    sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(sockets[1]!.updateMediaMessage).not.toHaveBeenCalled();
    expect(queued()).toEqual([`${GROUP}:A`]);
  } finally { clock?.mockRestore(); db.close(); }
});

it.each(['live', 'history'])('lets a ready photo pass an unresolved group in the same %s batch', async (kind) => {
  const UNKNOWN = '120363000000000004@g.us';
  let answer!: (groups: object) => void;
  const resolved = { ...group(GROUP, 'Daycare'), ...group(UNKNOWN, 'Daycare') };
  const { sockets } = fakeSockets([async () => group(GROUP, 'Daycare'), () => new Promise((resolve) => { answer = resolve; })]);
  const { db, queued } = await startDaemon({ BACKFILL: kind === 'history' ? 'true' : 'false' });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    sockets[0]!.deliver(photo('A'));
    await expect.poll(queued).toContain(`${GROUP}:A`);
    sockets[0]!.ev.emit('connection.update', { connection: 'close' });
    await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
    sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    const messages = [...photo('UNKNOWN', UNKNOWN)['messages.upsert'].messages, ...photo('READY')['messages.upsert'].messages];
    sockets[1]!.deliver(kind === 'history'
      ? { 'messaging-history.set': { messages } } as BaileysEventMap
      : { 'messages.upsert': { type: 'append', messages } });
    await expect.poll(queued, { timeout: 500 }).toContain(`${GROUP}:READY`);
    expect(queued()).not.toContain(`${UNKNOWN}:UNKNOWN`);
  } finally {
    answer(resolved);
    await expect.poll(queued).toHaveLength(3);
    db.close();
  }
});

const ZIP_GROUP = '120363000000000003@g.us';
const archive = (id: string, caption?: string) => ({ 'messages.upsert': { type: 'append', messages: [
  { key: { remoteJid: ZIP_GROUP, id }, message: { documentMessage: { fileName: 'export.zip', mimetype: 'application/zip', caption } } },
] } } as BaileysEventMap);
function zipBytes(contents: string): Buffer {
  const zip = new AdmZip();
  zip.addFile('IMG-20240101-WA0001.jpg', Buffer.from(contents));
  return zip.toBuffer();
}

it('downloads and imports a later ZIP while an earlier ZIP download is stalled', async () => {
  let finish!: () => void;
  const { sockets } = fakeSockets([async () => group(GROUP, 'Daycare')]);
  const { db } = await startDaemon({ BACKFILL_GROUP_JID: ZIP_GROUP });
  const albums = () => db.prepare('SELECT album_name FROM outbox ORDER BY album_name').pluck().all();
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    vi.mocked(downloadMediaMessage).mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(zipBytes('first')); }));
    sockets[0]!.deliver(archive('ZIP1', 'First'));
    await expect.poll(() => typeof finish).toBe('function');
    vi.mocked(downloadMediaMessage).mockResolvedValueOnce(zipBytes('second'));
    sockets[0]!.deliver(archive('ZIP2', 'Second'));
    await expect.poll(albums, { timeout: 500 }).toEqual(['Second']);
  } finally {
    finish();
    await expect.poll(() => sockets[0]!.sendMessage.mock.calls.length).toBe(2);
    expect(albums()).toEqual(['First', 'Second']);
    db.close();
  }
});

it('imports a captioned ZIP while an earlier captionless ZIP waits for the first lookup', async () => {
  let answer!: (groups: object) => void;
  const { sockets } = fakeSockets([() => new Promise((resolve) => { answer = resolve; })]);
  const { db } = await startDaemon({ BACKFILL_GROUP_JID: ZIP_GROUP });
  const albums = () => db.prepare('SELECT album_name FROM outbox ORDER BY album_name').pluck().all();
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    vi.mocked(downloadMediaMessage).mockResolvedValueOnce(zipBytes('first')).mockResolvedValueOnce(zipBytes('second'));
    sockets[0]!.deliver(archive('ZIP1'));
    await expect.poll(() => vi.mocked(downloadMediaMessage).mock.calls.length).toBe(1);
    sockets[0]!.deliver(archive('ZIP2', 'Explicit'));
    await expect.poll(albums, { timeout: 500 }).toEqual(['Explicit']);
  } finally {
    answer(group(GROUP, 'Daycare'));
    await expect.poll(() => sockets[0]!.sendMessage.mock.calls.length).toBe(2);
    expect(albums()).toEqual(['Daycare', 'Explicit']);
    db.close();
  }
});

it('retains the first resolved ZIP default across a disconnect before download finishes', async () => {
  let firstLookup!: (groups: object) => void;
  let nextLookup!: (groups: object) => void;
  let finish!: () => void;
  const { sockets } = fakeSockets([
    () => new Promise((resolve) => { firstLookup = resolve; }),
    () => new Promise((resolve) => { nextLookup = resolve; }),
  ]);
  const { db, queued } = await startDaemon({ BACKFILL_GROUP_JID: ZIP_GROUP, WHITELIST_GROUPS: 'Daycare,Park' });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    vi.mocked(downloadMediaMessage).mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(zipBytes('archive')); }));
    sockets[0]!.deliver(archive('ZIP'));
    await expect.poll(() => typeof finish).toBe('function');
    firstLookup(group(GROUP, 'Daycare'));
    sockets[0]!.deliver(photo('A'));
    await expect.poll(queued).toContain(`${GROUP}:A`);
    sockets[0]!.ev.emit('connection.update', { connection: 'close' });
    finish();
    await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
    sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    nextLookup(group(GROUP, 'Park'));
    await expect.poll(() => sockets.reduce((n, s) => n + s.sendMessage.mock.calls.length, 0)).toBe(1);
    expect(db.prepare("SELECT album_name FROM outbox WHERE group_jid = 'import'").pluck().all()).toEqual(['Daycare']);
  } finally { db.close(); }
});

it('releases ZIP import ownership after a malformed archive and deduplicates concurrent exports', async () => {
  const { sockets } = fakeSockets([async () => group(GROUP, 'Daycare')]);
  const { db } = await startDaemon({ BACKFILL_GROUP_JID: ZIP_GROUP });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    const bytes = zipBytes('same photo');
    vi.mocked(downloadMediaMessage).mockResolvedValueOnce(Buffer.from('broken ZIP')).mockResolvedValue(bytes);
    sockets[0]!.deliver(archive('BAD', 'Bad'));
    sockets[0]!.deliver(archive('GOOD1', 'Good'));
    sockets[0]!.deliver(archive('GOOD2', 'Good'));
    await expect.poll(() => sockets[0]!.sendMessage.mock.calls.length).toBe(3);
    const rows = db.prepare('SELECT album_name, file_path FROM outbox').all() as { album_name: string; file_path: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.album_name).toBe('Good');
    expect(readFileSync(rows[0]!.file_path).toString()).toBe('same photo');
    const replies = JSON.stringify(sockets[0]!.sendMessage.mock.calls);
    expect(replies).toContain('Backfill failed');
    expect(replies).toContain('already queued: 1');
  } finally { db.close(); }
});

it.each(['upsert', 'history'])('keeps a separate cold-start %s independent while serializing one deferred batch', async (kind) => {
  let answer!: (groups: object) => void;
  let release!: () => void;
  const { sockets } = fakeSockets([() => new Promise((resolve) => { answer = resolve; })]);
  const { db, queued } = await startDaemon({ BACKFILL: 'true' });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    vi.mocked(downloadMediaMessage).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(Buffer.from('stalled')); }));
    sockets[0]!.deliver({ 'messages.upsert': { type: 'append', messages: [
      ...photo('STALLED')['messages.upsert'].messages,
      ...photo('SAME_BATCH')['messages.upsert'].messages,
    ] } });
    sockets[0]!.deliver(kind === 'upsert' ? photo('INDEPENDENT')
      : { 'messaging-history.set': { messages: photo('INDEPENDENT')['messages.upsert'].messages } } as BaileysEventMap);
    answer(group(GROUP, 'Daycare'));
    await expect.poll(() => typeof release).toBe('function');
    await expect.poll(queued, { timeout: 500 }).toEqual([`${GROUP}:INDEPENDENT`]);
    expect(vi.mocked(downloadMediaMessage)).toHaveBeenCalledTimes(2);
  } finally {
    release?.();
    await expect.poll(queued).toHaveLength(3);
    db.close();
  }
});

it.each([
  { kind: 'upsert', close: 'logout' },
  { kind: 'history', close: 'logout' },
  { kind: 'upsert', close: 'transient' },
  { kind: 'history', close: 'transient' },
])('captures authorized deferred $kind photos after $close and skips an unresolved group', async ({ kind, close }) => {
  let answer!: (groups: object) => void;
  let release!: () => void;
  const { sockets } = fakeSockets([
    () => new Promise((resolve) => { answer = resolve; }),
    async () => group(GROUP, 'Daycare'),
  ]);
  const { db, queued } = await startDaemon({ BACKFILL: 'true' });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    vi.mocked(downloadMediaMessage).mockReset().mockImplementation(async (m) => {
      if (m.key.id === 'STALLED') return new Promise<Buffer>((resolve) => {
        release = () => resolve(Buffer.from('stalled'));
      });
      return Buffer.from('photo');
    });
    const messages = [
      ...photo('STALLED')['messages.upsert'].messages,
      ...photo('UNRESOLVED', '120363000000000009@g.us')['messages.upsert'].messages,
      ...photo('SAME_BATCH')['messages.upsert'].messages,
    ];
    sockets[0]!.deliver(kind === 'upsert' ? { 'messages.upsert': { type: 'append', messages } }
      : { 'messaging-history.set': { messages } } as BaileysEventMap);
    sockets[0]!.deliver(photo('INDEPENDENT'));
    // Let both deliveries defer every message before authorizing the group.
    await new Promise((resolve) => setImmediate(resolve));
    answer(group(GROUP, 'Daycare'));
    await expect.poll(() => typeof release).toBe('function');
    await expect.poll(queued).toEqual([`${GROUP}:INDEPENDENT`]);
    sockets[0]!.ev.emit('connection.update', { connection: 'close', lastDisconnect: {
      error: { output: { statusCode: close === 'logout' ? 401 : 500 } },
    } });
    if (close === 'transient') {
      await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
      sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    }
    release();
    await expect.poll(queued, { timeout: 500 }).toEqual([
      `${GROUP}:INDEPENDENT`, `${GROUP}:SAME_BATCH`, `${GROUP}:STALLED`,
    ]);
    expect(vi.mocked(downloadMediaMessage).mock.calls.map(([m]) => m.key.id).sort()).toEqual(['INDEPENDENT', 'SAME_BATCH', 'STALLED']);
    expect(sockets).toHaveLength(close === 'logout' ? 1 : 2);
  } finally {
    release?.();
    db.close();
  }
});

it.each([
  { kind: 'upsert', admit: false },
  { kind: 'history', admit: false },
  { kind: 'upsert', admit: true },
  { kind: 'history', admit: true },
])('does not let an unresolved group hold a deferred $kind capture after reconnect (admit=$admit)', async ({ kind, admit }) => {
  let firstLookup!: (groups: object) => void;
  let nextLookup!: (groups: object) => void;
  let release!: () => void;
  const UNKNOWN = '120363000000000009@g.us';
  const { sockets } = fakeSockets([
    () => new Promise((resolve) => { firstLookup = resolve; }),
    () => new Promise((resolve) => { nextLookup = resolve; }),
  ]);
  const { db, queued } = await startDaemon({ BACKFILL: 'true' });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    vi.mocked(downloadMediaMessage).mockImplementation(async (m) => {
      if (m.key.id === 'STALLED') return new Promise<Buffer>((resolve) => {
        release = () => resolve(Buffer.from('stalled'));
      });
      return Buffer.from('photo');
    });
    const messages = [
      ...photo('STALLED')['messages.upsert'].messages,
      ...photo('UNKNOWN', UNKNOWN)['messages.upsert'].messages,
      ...photo('READY')['messages.upsert'].messages,
    ];
    sockets[0]!.deliver(kind === 'upsert' ? { 'messages.upsert': { type: 'append', messages } }
      : { 'messaging-history.set': { messages } } as BaileysEventMap);
    await new Promise((resolve) => setImmediate(resolve));
    firstLookup(group(GROUP, 'Daycare'));
    await expect.poll(() => typeof release).toBe('function');
    expect(queued()).toEqual([]);
    expect(vi.mocked(downloadMediaMessage)).toHaveBeenCalledTimes(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'close' });
    await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
    sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    await expect.poll(() => typeof nextLookup).toBe('function');
    release();
    // Group lookup is still pending on the replacement socket.
    await expect.poll(queued, { timeout: 500 }).toEqual([`${GROUP}:READY`, `${GROUP}:STALLED`]);
    expect(vi.mocked(downloadMediaMessage).mock.calls.map(([m]) => m.key.id)).toEqual(['STALLED', 'READY']);
  } finally {
    release?.();
    nextLookup?.({ ...group(GROUP, 'Daycare'), ...(admit ? group(UNKNOWN, 'Daycare') : {}) });
    await expect.poll(queued).toEqual([
      `${GROUP}:READY`, `${GROUP}:STALLED`, ...(admit ? [`${UNKNOWN}:UNKNOWN`] : []),
    ]);
    expect(vi.mocked(downloadMediaMessage).mock.calls.map(([m]) => m.key.id)).toEqual([
      'STALLED', 'READY', ...(admit ? ['UNKNOWN'] : []),
    ]);
    db.close();
  }
});

it.each(['valid', 'invalid'])('sends one %s ZIP result after its first socket opens', async (kind) => {
  const { sockets } = fakeSockets([async () => group(GROUP, 'Daycare')]);
  const { db } = await startDaemon({ BACKFILL_GROUP_JID: ZIP_GROUP });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    vi.mocked(downloadMediaMessage).mockResolvedValueOnce(kind === 'valid' ? zipBytes('early') : Buffer.from('broken ZIP'));
    sockets[0]!.deliver(archive('EARLY_ZIP', 'Explicit'));
    await expect.poll(() => vi.mocked(downloadMediaMessage).mock.calls.length).toBe(1);
    if (kind === 'valid') await expect.poll(() => db.prepare('SELECT COUNT(*) FROM outbox').pluck().get()).toBe(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(sockets[0]!.sendMessage).not.toHaveBeenCalled();
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    await expect.poll(() => sockets[0]!.sendMessage.mock.calls.length).toBe(1);
    const text = JSON.stringify(sockets[0]!.sendMessage.mock.calls);
    expect(text).toContain(kind === 'valid' ? 'Backfill queued' : 'Backfill failed');
  } finally { db.close(); }
});

it.each(['recovered', 'deadline', 'unavailable'])('resumes real ZIP phone recovery across a disconnect (%s)', async (result) => {
  recovery.real = true;
  const mediaKey = Buffer.alloc(32, 7);
  const { sockets } = fakeSockets([async () => group(GROUP, 'Daycare'), async () => group(GROUP, 'Daycare')]);
  const { db } = await startDaemon({ BACKFILL_GROUP_JID: ZIP_GROUP });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    vi.mocked(downloadMediaMessage).mockImplementationOnce((async (m, _type, _options, ctx) => {
      await ctx!.reuploadRequest(m);
      return zipBytes('recovered ZIP');
    }) as typeof downloadMediaMessage);
    const event = archive('EXPIRED', 'Recovered');
    const message = event['messages.upsert'].messages[0]!;
    Object.assign(message.message!.documentMessage!, { mediaKey, directPath: '/old', url: 'https://mmg.whatsapp.net/old' });
    sockets[0]!.deliver(event);
    await expect.poll(() => sockets[0]!.sendNode.mock.calls.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'close' });
    expect(sockets[0]!.ev.listenerCount('messages.media-update')).toBe(0);
    await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
    if (result === 'deadline') await vi.advanceTimersByTimeAsync(61_000);
    sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    if (result !== 'deadline') {
      await expect.poll(() => sockets[1]!.sendNode.mock.calls.length).toBe(1);
      const iv = Buffer.alloc(12, 3);
      const retryKey = hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' });
      const payload = proto.MediaRetryNotification.encode({
        result: result === 'recovered' ? proto.MediaRetryNotification.ResultType.SUCCESS : proto.MediaRetryNotification.ResultType.NOT_FOUND,
        directPath: '/new',
      }).finish();
      sockets[1]!.ev.emit('messages.media-update', [{ key: message.key,
        media: { iv, ciphertext: aesEncryptGCM(payload, retryKey, iv, Buffer.from(message.key.id!)) },
      }]);
    }
    await expect.poll(() => sockets[1]!.sendMessage.mock.calls.length).toBe(1);
    expect(sockets[0]!.sendMessage).not.toHaveBeenCalled();
    expect(sockets[1]!.sendNode).toHaveBeenCalledTimes(result === 'deadline' ? 0 : 1);
    expect(sockets[1]!.ev.listenerCount('messages.media-update')).toBe(0);
    const count = db.prepare('SELECT COUNT(*) FROM outbox').pluck().get();
    expect(count).toBe(result === 'recovered' ? 1 : 0);
    expect(JSON.stringify(sockets[1]!.sendMessage.mock.calls)).toContain(result === 'recovered' ? 'Backfill queued' : 'Backfill failed');
  } finally { db.close(); }
});

it.each(['logout', 'transient'])('settles ZIP album and summary waits after %s without delaying shutdown', async (kind) => {
  let failLookup!: (err: Error) => void;
  let finishDownload!: () => void;
  const { sockets } = fakeSockets([
    () => new Promise((_, reject) => { failLookup = reject; }),
    async () => group(GROUP, 'Daycare'),
  ]);
  const { db } = await startDaemon({ BACKFILL_GROUP_JID: ZIP_GROUP });
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  let shutdownStarted = false;
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    vi.mocked(downloadMediaMessage).mockResolvedValueOnce(zipBytes('captionless'));
    sockets[0]!.deliver(archive('ALBUM_WAIT'));
    await expect.poll(() => vi.mocked(downloadMediaMessage).mock.calls.length).toBe(1);
    vi.mocked(downloadMediaMessage).mockImplementationOnce(() => new Promise((resolve) => {
      finishDownload = () => resolve(zipBytes('captioned'));
    }));
    sockets[0]!.deliver(archive('SUMMARY_WAIT', 'Explicit'));
    await expect.poll(() => typeof finishDownload).toBe('function');
    failLookup(new Error('Connection Closed'));
    sockets[0]!.ev.emit('connection.update', { connection: 'close', lastDisconnect: {
      error: { output: { statusCode: kind === 'logout' ? 401 : 500 } },
    } });
    finishDownload();
    if (kind === 'transient') {
      await expect.poll(() => (pass(1_000), sockets.length)).toBe(2);
      sockets[1]!.ev.emit('connection.update', { connection: 'open' });
      await expect.poll(() => sockets[1]!.sendMessage.mock.calls.length).toBe(2);
    }
    const albums = () => db.prepare('SELECT album_name FROM outbox ORDER BY album_name').pluck().all();
    await expect.poll(albums, { timeout: 500 }).toEqual(kind === 'logout' ? ['Explicit', 'WhatsApp Backfill'] : ['Daycare', 'Explicit']);
    if (kind === 'logout') {
      expect(sockets).toHaveLength(1);
      expect(sockets[0]!.sendMessage).not.toHaveBeenCalled();
    }
    const before = signalListeners.get('SIGTERM')!;
    const ownShutdown = process.listeners('SIGTERM').find((listener) => !before.has(listener))!;
    shutdownStarted = true;
    ownShutdown('SIGTERM');
    // No clock advance: pending ZIP jobs must not consume the eight-second grace.
    await expect.poll(() => exit.mock.calls.length, { timeout: 500 }).toBe(1);
    expect(exit).toHaveBeenCalledWith(0);
  } finally {
    finishDownload?.();
    if (shutdownStarted && exit.mock.calls.length === 0) await vi.advanceTimersByTimeAsync(8_000);
    exit.mockRestore();
    db.close();
  }
});


it('uses one WhatsApp connection for two routed owners and downloads nothing for an unconfigured group', async () => {
  const OTHER = '222@g.us';
  const { sockets } = fakeSockets([async () => ({ ...group(GROUP, 'Daycare'), ...group(OTHER, 'Daycare') })]);
  const configDir = mkdtempSync(join(tmpdir(), 'routed-startup-')); directories.push(configDir);
  for (const id of ['alice', 'bob']) writeFileSync(join(configDir, id), `${id}-key`, { mode: 0o600 });
  const path = join(configDir, 'routing.json');
  writeFileSync(path, JSON.stringify({ version: 1, targets: { alice: { apiKeyFile: 'alice' }, bob: { apiKeyFile: 'bob' } },
    routes: { [GROUP]: { target: 'alice', album: 'A' }, [OTHER]: { target: 'bob', album: 'B' } } }));
  const { db, queued } = await startDaemon({ IMMICH_ROUTING_FILE: path, IMMICH_API_KEY: '', WHITELIST_GROUPS: '' });
  try {
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0]!.ev.emit('connection.update', { connection: 'open' });
    sockets[0]!.deliver(photo('ALICE')); sockets[0]!.deliver(photo('BOB', OTHER));
    await expect.poll(queued).toHaveLength(2);
    expect(db.prepare('SELECT target_id, album_name FROM outbox ORDER BY target_id').all()).toEqual([
      { target_id: 'alice', album_name: 'A' }, { target_id: 'bob', album_name: 'B' },
    ]);
    vi.mocked(downloadMediaMessage).mockClear(); sockets[0]!.deliver(photo('REJECT', '333@g.us'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(downloadMediaMessage).not.toHaveBeenCalled(); expect(queued()).toHaveLength(2); expect(sockets).toHaveLength(1);
  } finally { db.close(); }
});
