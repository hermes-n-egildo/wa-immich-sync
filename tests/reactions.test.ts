import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { WAMessage } from '@whiskeysockets/baileys';
import { openDb } from '../src/sync/db.ts';
import { DedupStore } from '../src/sync/dedupStore.ts';
import { startDrain } from '../src/sync/drain.ts';
import { createIngest } from '../src/sync/ingest.ts';
import { OutboxStore } from '../src/sync/outboxStore.ts';
import {
  createSyncedReactor,
  PendingReactionStore,
  type SyncedReactorDeps,
} from '../src/sync/reactions.ts';

const KEY = { remoteJid: 'g@g.us', id: 'A1', fromMe: false, participant: 'sender@lid' };

function setup(deps: Partial<SyncedReactorDeps> = {}) {
  const db = openDb(':memory:');
  const dedup = new DedupStore(db);
  const outbox = new OutboxStore(db);
  const store = new PendingReactionStore(db);
  const sock = { sendMessage: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({})) };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const flush = createSyncedReactor({ store, emoji: '✅', getSock: () => sock, logger, ...deps });
  const synced = (id = 'A1') => {
    store.add(`g@g.us:${id}`, { ...KEY, id });
    dedup.markDone(`g@g.us:${id}`, 'g@g.us', 'asset', 'created');
  };
  const enqueue = (id = 'A1') =>
    outbox.enqueue({
      messageId: `g@g.us:${id}`,
      groupJid: 'g@g.us',
      albumName: '',
      filePath: '/nowhere',
      fileName: 'a.jpg',
      mimeType: 'image/jpeg',
      capturedAt: 1,
      createdAt: 1,
    });
  return { db, dedup, outbox, store, sock, logger, flush, synced, enqueue };
}

describe('synced reactions', () => {
  it('shows captured first and synced only after Immich accepts the file', async () => {
    const { dedup, outbox, store, sock, logger, flush } = setup();
    const uploadBlob = vi.fn().mockRejectedValueOnce(new Error('immich down'));
    uploadBlob.mockResolvedValue({ assetId: 'asset', status: 'created' });
    let at = Date.now();
    let flushed: Promise<void> | undefined;
    const drain = startDrain({
      immich: { uploadBlob, ensureAlbum: vi.fn(async () => 'album'), addToAlbum: vi.fn(async () => undefined) },
      outbox,
      logger,
      batchSize: 10,
      baseBackoffMs: 1000,
      maxBackoffMs: 1000,
      now: () => at,
      autoStart: false,
      afterTick: () => {
        flushed = flush();
      },
    });
    const ingest = createIngest({
      config: {
        whitelist: ['Daycare'],
        mediaTypes: ['image'],
        backfill: false,
        albumMode: 'per-group',
        reactionEmoji: '⏳',
        storedReactionEmoji: '✅',
      },
      dedup,
      outbox,
      outboxDir: mkdtempSync(join(tmpdir(), 'reactions-test-')),
      logger,
      trackReaction: (id, key) => store.add(id, key),
      extract: async () => ({
        messageId: 'g@g.us:A1',
        rawMessageId: 'A1',
        groupJid: 'g@g.us',
        groupName: 'Daycare',
        kind: 'image',
        mimeType: 'image/jpeg',
        fileName: 'a.jpg',
        timestamp: new Date(at),
        buffer: Buffer.from('photo'),
      }),
    });
    ingest.setGroups([{ jid: 'g@g.us', name: 'Daycare' }]);
    const sent = () => sock.sendMessage.mock.calls.map((c) => c[1]);

    await ingest.ingest(sock as never, { key: KEY, message: { imageMessage: {} } } as WAMessage);
    await drain.tick();
    await flushed;
    expect(sent()).toEqual([{ react: { text: '⏳', key: KEY } }]);

    at += 60_000;
    await drain.tick();
    await flushed;
    await flush();
    expect(sent()).toEqual([
      { react: { text: '⏳', key: KEY } },
      { react: { text: '✅', key: KEY } },
    ]);
  });

  it('keeps the reaction while disconnected and sends it later, also after a restart', async () => {
    let online = false;
    const s = setup({ maxAttempts: 1, getSock: () => (online ? s.sock : null) });
    s.synced();
    await s.flush();
    await s.flush();
    expect(s.sock.sendMessage).not.toHaveBeenCalled();

    online = true;
    const restarted = createSyncedReactor({
      store: new PendingReactionStore(s.db),
      emoji: '✅',
      getSock: () => s.sock,
      logger: s.logger,
    });
    await restarted();
    expect(s.sock.sendMessage).toHaveBeenCalledExactlyOnceWith('g@g.us', {
      react: { text: '✅', key: KEY },
    });
  });

  it('retries a failure, does not block other messages, and gives up at the limit', async () => {
    const s = setup({ maxAttempts: 2 });
    s.synced('BAD');
    s.synced('GOOD');
    s.sock.sendMessage.mockImplementation(async (_jid, content) => {
      if ((content as { react: { key: { id: string } } }).react.key.id === 'BAD') throw new Error('no');
    });
    await s.flush();
    expect(s.store.ready(10).map((r) => r.messageId)).toEqual(['g@g.us:BAD']);
    await s.flush();
    expect(s.store.ready(10)).toEqual([]);
  });

  it('recovers from a send that never completes', async () => {
    const s = setup({ sendTimeoutMs: 5 });
    s.synced();
    s.sock.sendMessage.mockReturnValueOnce(new Promise(() => {}));
    await s.flush();
    await s.flush();
    expect(s.sock.sendMessage).toHaveBeenCalledTimes(2);
    expect(s.store.ready(10)).toEqual([]);
  });

  it('forgets dropped messages but keeps queued ones', () => {
    const s = setup();
    s.enqueue('QUEUED');
    s.store.add('g@g.us:QUEUED', KEY);
    s.store.add('g@g.us:DROPPED', KEY);
    s.store.prune();
    const left = s.db.prepare('SELECT message_id FROM pending_reactions').all();
    expect(left).toEqual([{ message_id: 'g@g.us:QUEUED' }]);
  });

  it('never rejects, even when the database fails', async () => {
    const s = setup();
    s.db.close();
    await expect(s.flush()).resolves.toBeUndefined();
    expect(s.logger.warn).toHaveBeenCalled();
  });
});
