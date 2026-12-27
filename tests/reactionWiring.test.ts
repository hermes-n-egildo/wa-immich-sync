import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { WAMessage } from '@whiskeysockets/baileys';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { renameNotice } from './helpers/renameNotice.ts';

/** Drives the real daemon entry point with a fake WhatsApp client, as backfillGroupAuth does. */

const G = '111@g.us';

const mocks = vi.hoisted(() => ({ startWaClient: vi.fn(), startBackfill: vi.fn(() => ({ stop: () => {} })) }));
vi.mock('../src/wa/client.ts', () => ({ startWaClient: mocks.startWaClient }));
vi.mock('../src/sync/backfill.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sync/backfill.ts')>()),
  startBackfill: mocks.startBackfill,
}));
vi.mock('@whiskeysockets/baileys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@whiskeysockets/baileys')>()),
  downloadMediaMessage: vi.fn(async () => Buffer.from('photo')),
}));

function fakeSock() {
  const ws = Object.assign(new EventEmitter(), { isOpen: true });
  return {
    groupFetchAllParticipating: vi.fn(async (): Promise<unknown> => ({ [G]: { id: G, subject: 'Family' } })),
    relayMessage: vi.fn(async (_jid: string, _message: unknown, { messageId }: { messageId: string }) => {
      setImmediate(() => ws.emit('CB:ack,class:message', { attrs: { id: messageId } }));
    }),
    sendMessage: vi.fn(async () => undefined),
    updateMediaMessage: vi.fn(),
    ws,
  };
}
const photo = (id: string) =>
  ({
    key: { remoteJid: G, id, fromMe: false, participant: 'sender@lid' },
    messageTimestamp: 1_700_000_000,
    message: { imageMessage: { mimetype: 'image/jpeg' } },
  }) as unknown as WAMessage;
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

let dir: string;
beforeEach(() => {
  mocks.startBackfill.mockClear();
  dir = mkdtempSync(join(tmpdir(), 'wa-reaction-wiring-'));
  vi.resetModules();
  mocks.startWaClient.mockReset().mockResolvedValue(undefined);
  for (const [name, value] of Object.entries({
    WHITELIST_GROUPS: 'Family',
    BACKFILL: 'false',
    BACKFILL_GROUP_JID: '',
    SYNC_REACTION_EMOJI: '⏳',
    STORED_REACTION_EMOJI: '✅',
    IMMICH_URL: 'http://127.0.0.1:9',
    IMMICH_API_KEY: 'test-key',
    OUTBOX_DIR: join(dir, 'outbox'),
    DEDUP_DB: join(dir, 'synced.db'),
    WA_AUTH_DIR: join(dir, 'auth'),
    HEALTH_FILE: join(dir, 'health.json'),
    LOG_LEVEL: 'silent',
  }))
    vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function boot() {
  await import('../src/index.ts');
  await vi.waitFor(() => expect(mocks.startWaClient).toHaveBeenCalled());
  return mocks.startWaClient.mock.calls[0]![0];
}

it('reacts only on a connection that has confirmed the whitelist itself', async () => {
  const opts = await boot();
  const first = fakeSock();
  await opts.onReady(first);
  opts.onCaughtUp?.(first);
  await opts.onMessage(first, photo('A1'));
  await settle();
  expect(first.relayMessage).toHaveBeenCalledTimes(1);

  // Renamed while still connected: capture goes on, posting stops.
  first.ws.emit('CB:notification', renameNotice(G, 'Strangers'));
  await opts.onMessage(first, photo('A2'));
  await settle();
  expect(first.relayMessage).toHaveBeenCalledTimes(1);

  // Reconnected, but the group lookup fails: the old whitelist must not be reused.
  first.ws.isOpen = false;
  const second = fakeSock();
  second.groupFetchAllParticipating.mockRejectedValue(new Error('timed out'));
  await opts.onReady(second);
  opts.onCaughtUp?.(second);
  await settle();
  expect(second.relayMessage).not.toHaveBeenCalled();

  second.ws.isOpen = false;
  const third = fakeSock();
  await opts.onReady(third);
  opts.onCaughtUp?.(third);
  await settle();
  expect(third.relayMessage).toHaveBeenCalledTimes(1);
});

it('captures but does not react when a rename overtakes the lookup', async () => {
  const opts = await boot();
  const sock = fakeSock();
  sock.groupFetchAllParticipating.mockImplementationOnce(async () => {
    sock.ws.emit('CB:notification', renameNotice(G, 'Strangers'));
    return { [G]: { id: G, subject: 'Family' } };
  });
  await opts.onReady(sock);
  opts.onCaughtUp?.(sock);
  await opts.onMessage(sock, photo('A1'));
  await settle();
  expect(sock.relayMessage).not.toHaveBeenCalled();
  const db = new Database(join(dir, 'synced.db'), { readonly: true });
  expect(db.prepare('SELECT COUNT(*) AS n FROM outbox').get()).toEqual({ n: 1 });
  db.close();
});

it('stops reacting, but not capturing, after the login data failed', async () => {
  const opts = await boot();
  const sock = fakeSock();
  await opts.onReady(sock);
  opts.onCaughtUp?.(sock);
  opts.onLoginFailure!();
  await opts.onMessage(sock, photo('A1'));
  await settle();
  expect(sock.relayMessage).not.toHaveBeenCalled();
  const db = new Database(join(dir, 'synced.db'), { readonly: true });
  expect(db.prepare('SELECT COUNT(*) AS n FROM outbox').get()).toEqual({ n: 1 });
  db.close();
});

it('captures but does not react before the connection has caught up', async () => {
  const opts = await boot();
  const sock = fakeSock();
  await opts.onReady(sock);
  await opts.onMessage(sock, photo('A1'));
  await settle();
  expect(sock.relayMessage).not.toHaveBeenCalled();
  opts.onCaughtUp!(sock);
  await settle();
  expect(sock.relayMessage).toHaveBeenCalledTimes(1);
});

it('still captures when reactions cannot start', async () => {
  const blocked = new Database(join(dir, 'synced.db'));
  blocked.exec('CREATE TABLE reaction_queue_due (x)'); // the name its index needs
  blocked.close();
  const opts = await boot();
  const sock = fakeSock();
  await opts.onReady(sock);
  opts.onCaughtUp?.(sock);
  await opts.onMessage(sock, photo('A1'));
  await settle();
  expect(sock.relayMessage).not.toHaveBeenCalled();
  const db = new Database(join(dir, 'synced.db'), { readonly: true });
  expect(db.prepare('SELECT COUNT(*) AS n FROM outbox').get()).toEqual({ n: 1 });
  db.close();
});

it('captures and backfills once a late whitelist lookup succeeds, with reactions off', async () => {
  vi.stubEnv('SYNC_REACTION_EMOJI', '');
  vi.stubEnv('STORED_REACTION_EMOJI', '');
  vi.stubEnv('BACKFILL', 'true');
  const opts = await boot();
  expect(opts.updateOutgoing).toBeUndefined();
  const sock = fakeSock();
  let lookUpAgain!: () => void;
  const { setTimeout: realSetTimeout } = globalThis;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    if (ms !== undefined && ms >= 4_000 && ms <= 6_000) lookUpAgain = fn;
    return realSetTimeout(() => {}, 0);
  }) as never);
  sock.groupFetchAllParticipating.mockRejectedValueOnce(new Error('timed out'));
  await opts.onReady(sock);
  opts.onCaughtUp?.(sock);
  vi.mocked(setTimeout).mockRestore();
  expect(mocks.startBackfill).not.toHaveBeenCalled();

  lookUpAgain();
  await settle();
  expect(mocks.startBackfill).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sock, groupJids: [G] }));
  await opts.onMessage(sock, photo('A1'));
  const db = new Database(join(dir, 'synced.db'), { readonly: true });
  expect(db.prepare('SELECT COUNT(*) AS n FROM outbox').get()).toEqual({ n: 1 });
  db.close();
});

it('updates resent reactions, and starts backfill once per connection', async () => {
  vi.stubEnv('BACKFILL', 'true');
  const opts = await boot();
  const sock = fakeSock();
  await opts.onReady(sock);
  opts.onCaughtUp?.(sock);
  expect(mocks.startBackfill).toHaveBeenCalledTimes(1);
  const reaction = (text: string) => ({ reactionMessage: { key: { remoteJid: G, id: 'A1' }, text } });
  expect(opts.updateOutgoing!(reaction('⏳'))).toEqual(reaction('⏳'));
  const db = new Database(join(dir, 'synced.db'));
  db.prepare("INSERT INTO synced (message_id, group_jid, status, created_at) VALUES (?, ?, 'created', 1)").run(`${G}:A1`, G);
  db.close();
  expect(opts.updateOutgoing!(reaction('⏳'))).toEqual(reaction('✅'));
  // Renamed off the whitelist: ✅ may never have been shown there, and must not be now.
  sock.ws.emit('CB:notification', renameNotice(G, 'Strangers'));
  expect(opts.updateOutgoing!(reaction('⏳'))).toEqual(reaction('⏳'));
});
