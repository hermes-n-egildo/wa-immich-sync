import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { downloadMediaMessage, type BaileysEventMap } from '@whiskeysockets/baileys';
import { openDb } from '../src/sync/db.ts';

/** The whole daemon, as `npm start` runs it; only WhatsApp is faked, and Immich is unreachable. */
const { makeWASocket } = vi.hoisted(() => ({ makeWASocket: vi.fn() }));
vi.mock('@whiskeysockets/baileys', async (importActual) => ({
  ...(await importActual<typeof import('@whiskeysockets/baileys')>()),
  default: makeWASocket,
  downloadMediaMessage: vi.fn(async () => Buffer.from('photo')),
  fetchLatestBaileysVersion: vi.fn(async () => ({ version: [2, 3000, 0] })),
}));
// Exercise routing through real daemon startup; the bounded protocol response
// wait itself is covered separately against Baileys' helpers.
vi.mock('../src/wa/mediaReupload.ts', () => ({
  requestMediaReupload: (sock: { updateMediaMessage: (m: unknown) => unknown }, m: unknown, signal: AbortSignal) => {
    signal.throwIfAborted();
    return sock.updateMediaMessage(m);
  },
}));

const GROUP = '120363000000000000@g.us';

/** Sockets in the order the daemon opened them, each answering group queries with `groups`. */
function fakeSockets(groups: (() => Promise<object>)[]) {
  const sockets: {
    ev: EventEmitter;
    deliver: (events: Partial<BaileysEventMap>) => void;
    updateMediaMessage: ReturnType<typeof vi.fn>;
  }[] = [];
  const groupFetchAllParticipating = vi.fn(async () => groups.shift()!());
  makeWASocket.mockImplementation(() => {
    const entry = { deliver: () => {}, updateMediaMessage: vi.fn() } as unknown as (typeof sockets)[number];
    const process = (handler: typeof entry.deliver) => void (entry.deliver = handler);
    entry.ev = Object.assign(new EventEmitter(), { flush: () => {}, process });
    sockets.push(entry);
    const ws = Object.assign(new EventEmitter(), { isOpen: true });
    entry.ev.on('connection.update', ({ connection }) => (ws.isOpen = connection !== 'close'));
    return { ev: entry.ev, ws, end: () => {}, groupFetchAllParticipating, updateMediaMessage: entry.updateMediaMessage };
  });
  return { sockets, groupFetchAllParticipating };
}

let umask: number;
let signalListeners: Map<'SIGINT' | 'SIGTERM', Set<Function>>;
let directories: string[];
beforeEach(() => {
  umask = process.umask();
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
async function startDaemon() {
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
