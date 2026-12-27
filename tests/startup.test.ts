import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BaileysEventMap } from '@whiskeysockets/baileys';
import { openDb } from '../src/sync/db.ts';

/** The whole daemon, as `npm start` runs it; only WhatsApp is faked, and Immich is unreachable. */
const { makeWASocket } = vi.hoisted(() => ({ makeWASocket: vi.fn() }));
vi.mock('@whiskeysockets/baileys', async (importActual) => ({
  ...(await importActual<typeof import('@whiskeysockets/baileys')>()),
  default: makeWASocket,
  downloadMediaMessage: vi.fn(async () => Buffer.from('photo')),
  fetchLatestBaileysVersion: vi.fn(async () => ({ version: [2, 3000, 0] })),
}));

const GROUP = '120363000000000000@g.us';

/** Sockets in the order the daemon opened them, each answering group queries with `groups`. */
function fakeSockets(groups: (() => Promise<object>)[]) {
  const sockets: { ev: EventEmitter; deliver: (events: Partial<BaileysEventMap>) => void }[] = [];
  const groupFetchAllParticipating = vi.fn(async () => groups.shift()!());
  makeWASocket.mockImplementation(() => {
    const entry = { deliver: () => {} } as unknown as (typeof sockets)[number];
    const process = (handler: typeof entry.deliver) => void (entry.deliver = handler);
    entry.ev = Object.assign(new EventEmitter(), { flush: () => {}, process });
    sockets.push(entry);
    const ws = Object.assign(new EventEmitter(), { isOpen: true });
    entry.ev.on('connection.update', ({ connection }) => (ws.isOpen = connection !== 'close'));
    return { ev: entry.ev, ws, end: () => {}, groupFetchAllParticipating };
  });
  return { sockets, groupFetchAllParticipating };
}

let umask: number;
beforeEach(() => {
  umask = process.umask();
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  process.umask(umask);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each([{ then: 'the connection is lost', reconnect: true }, { then: 'WhatsApp answers later', reconnect: false }])(
  'keeps a photo received before the groups are known when the first query fails and $then',
  async ({ reconnect }) => {
    const dir = mkdtempSync(join(tmpdir(), 'startup-'));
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
    let fail!: (err: Error) => void;
    const { sockets, groupFetchAllParticipating } = fakeSockets([
      () => new Promise((_, reject) => (fail = reject)),
      async () => ({ [GROUP]: { id: GROUP, subject: 'Daycare' } }),
    ]);
    await import('../src/index.ts');
    await expect.poll(() => sockets.length).toBe(1);

    const [first] = sockets;
    first!.ev.emit('connection.update', { connection: 'open' });
    const key = { remoteJid: GROUP, id: 'EARLY', participant: '900000000002@lid' };
    first!.deliver({
      'messages.upsert': { type: 'append', messages: [{ key, message: { imageMessage: {} }, messageTimestamp: 1_700_000_000 }] },
    } as unknown as BaileysEventMap);
    if (reconnect) first!.ev.emit('connection.update', { connection: 'close' });
    fail(new Error('Connection Closed'));

    const db = openDb(env.DEDUP_DB);
    const queued = () => db.prepare('SELECT COUNT(*) AS n FROM outbox').get();
    if (reconnect) {
      await expect.poll(() => (vi.advanceTimersByTime(1_000), sockets.length)).toBe(2);
      expect(queued()).toEqual({ n: 0 });
      sockets[1]!.ev.emit('connection.update', { connection: 'open' });
    }
    await expect.poll(() => (vi.advanceTimersByTime(5_000), queued())).toEqual({ n: 1 });
    expect(groupFetchAllParticipating).toHaveBeenCalledTimes(2);
    db.close();
  },
);
