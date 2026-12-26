import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WAMessage } from '@whiskeysockets/baileys';
import { openDb } from '../src/sync/db.ts';
import { DedupStore } from '../src/sync/dedupStore.ts';
import { startDrain } from '../src/sync/drain.ts';
import { createIngest } from '../src/sync/ingest.ts';
import { OutboxStore } from '../src/sync/outboxStore.ts';
import { AWAIT_SERVER_ACK, createReactor, ReactionStore, type ReactorDeps } from '../src/sync/reactions.ts';

const G = 'g@g.us';
const DAY = 24 * 60 * 60_000;
const key = (id = 'A1', remoteJid = G) => ({ remoteJid, id, fromMe: false, participant: 'sender@lid' });

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function fakeSock() {
  const ws = { isOpen: true };
  const relayMessage = vi.fn(async (..._a: unknown[]): Promise<unknown> => 'id');
  /** Every reaction sent, as "message id + emoji". */
  const sent = () =>
    relayMessage.mock.calls.map(([, m]) => {
      const r = (m as { reactionMessage: { key: { id: string }; text: string } }).reactionMessage;
      return r.key.id + r.text;
    });
  return { ws, relayMessage, sent, sock: { ws, relayMessage } as never };
}

function setup(deps: Partial<ReactorDeps> = {}, db: Database.Database = openDb(':memory:')) {
  const dedup = new DedupStore(db);
  const outbox = new OutboxStore(db);
  const store = new ReactionStore(db);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const clock = { at: Date.now() };
  const reactor = createReactor({
    store,
    emojis: { captured: '⏳', stored: '✅' },
    logger,
    now: () => clock.at,
    ...deps,
  });
  stops.push(reactor.stop);
  const capture = (id = 'A1', jid = G) =>
    outbox.enqueue(
      {
        messageId: `${jid}:${id}`,
        groupJid: jid,
        albumName: '',
        filePath: '/nowhere',
        fileName: 'a.jpg',
        mimeType: 'image/jpeg',
        capturedAt: 1,
        createdAt: 1,
      },
      () => reactor.track(`${jid}:${id}`, key(id, jid)),
    );
  const sync = (id = 'A1') => {
    const row = outbox.due(Date.now(), 100).find((r) => r.messageId === `${G}:${id}`)!;
    outbox.markSyncedAndRemove(row, 'asset', 'created');
    reactor.kick();
  };
  const owed = () =>
    (db.prepare('SELECT message_id FROM reaction_queue').all() as { message_id: string }[]).map(
      (r) => r.message_id.split(':')[1],
    );
  return { db, dedup, outbox, store, logger, clock, reactor, capture, sync, owed };
}

/** Let the worker run until it has nothing left to do. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe('progress reactions', () => {
  it('shows captured first, and stored only once the upload and album filing succeed', async () => {
    const s = setup();
    const wa = fakeSock();
    const addToAlbum = vi.fn(async () => undefined);
    addToAlbum.mockRejectedValueOnce(new Error('immich down'));
    let at = Date.now();
    const drain = startDrain({
      immich: {
        uploadBlob: vi.fn(async () => ({ assetId: 'asset', status: 'created' })) as never,
        ensureAlbum: vi.fn(async () => 'album'),
        addToAlbum,
      },
      outbox: s.outbox,
      logger: s.logger,
      batchSize: 10,
      baseBackoffMs: 1000,
      maxBackoffMs: 1000,
      now: () => at,
      autoStart: false,
      onSynced: s.reactor.kick,
    });
    const ingest = createIngest({
      config: { whitelist: ['Daycare'], mediaTypes: ['image'], backfill: false, albumMode: 'per-group' },
      dedup: s.dedup,
      outbox: s.outbox,
      outboxDir: mkdtempSync(join(tmpdir(), 'reactions-test-')),
      logger: s.logger,
      trackReaction: s.reactor.track,
      extract: async () => ({
        messageId: `${G}:A1`,
        rawMessageId: 'A1',
        groupJid: G,
        groupName: 'Daycare',
        kind: 'image',
        mimeType: 'image/jpeg',
        fileName: 'a.jpg',
        timestamp: new Date(at),
        buffer: Buffer.from('photo'),
      }),
    });
    ingest.setGroups([{ jid: G, name: 'Daycare' }]);
    s.reactor.connect(wa.sock, [G]);

    await ingest.ingest({} as never, { key: key(), message: { imageMessage: {} } } as WAMessage);
    await settle();
    await drain.tick();
    await settle();
    expect(wa.sent()).toEqual(['A1⏳']);
    expect(wa.relayMessage).toHaveBeenCalledWith(
      G,
      { reactionMessage: { key: key(), text: '⏳', senderTimestampMs: s.clock.at } },
      AWAIT_SERVER_ACK,
    );

    at += 60_000;
    await drain.tick();
    await settle();
    expect(wa.sent()).toEqual(['A1⏳', 'A1✅']);
    expect(s.owed()).toEqual([]);
  });

  it('marks each photo as it is stored, without waiting for the rest of the batch', async () => {
    const s = setup();
    const wa = fakeSock();
    const file = join(mkdtempSync(join(tmpdir(), 'reactions-test-')), 'a.jpg');
    writeFileSync(file, 'photo');
    for (const id of ['A1', 'A2']) {
      s.capture(id);
      s.db.prepare('UPDATE outbox SET file_path = ? WHERE message_id = ?').run(file + id, `${G}:${id}`);
      writeFileSync(file + id, 'photo');
    }
    s.reactor.connect(wa.sock, [G]);
    await settle();
    let finishSecond!: () => void;
    const second = new Promise<void>((resolve) => (finishSecond = resolve));
    let uploads = 0;
    const drain = startDrain({
      immich: {
        uploadBlob: (async () => {
          if (++uploads === 2) await second;
          return { assetId: 'asset', status: 'created' };
        }) as never,
        ensureAlbum: async () => 'album',
        addToAlbum: async () => undefined,
      },
      outbox: s.outbox,
      logger: s.logger,
      batchSize: 10,
      baseBackoffMs: 1,
      maxBackoffMs: 1,
      autoStart: false,
      onSynced: s.reactor.kick,
    });
    const tick = drain.tick();
    await expect.poll(() => wa.sent()).toEqual(['A1⏳', 'A2⏳', 'A1✅']);
    finishSecond();
    await tick;
    await settle();
    expect(wa.sent().at(-1)).toBe('A2✅');
  });

  it('never overtakes a slow captured reaction with the stored one', async () => {
    const s = setup();
    const wa = fakeSock();
    let accept!: () => void;
    wa.relayMessage.mockReturnValueOnce(new Promise<void>((resolve) => (accept = resolve)));
    s.reactor.connect(wa.sock, [G]);
    s.capture();
    await settle();
    s.sync();
    s.capture('A2');
    await settle();
    expect(wa.sent()).toEqual(['A1⏳']);
    accept();
    await settle();
    expect(wa.sent()).toEqual(['A1⏳', 'A1✅', 'A2⏳']);
  });

  it('skips the captured reaction when the photo is already stored', async () => {
    const s = setup();
    const wa = fakeSock();
    s.capture();
    s.sync();
    s.reactor.connect(wa.sock, [G]);
    await settle();
    expect(wa.sent()).toEqual(['A1✅']);
  });

  it.each([
    [{ captured: '⏳' }, ['A1⏳']],
    [{ stored: '✅' }, ['A1✅']],
  ])('works with only %o set', async (emojis, expected) => {
    const s = setup({ emojis });
    const wa = fakeSock();
    s.reactor.connect(wa.sock, [G]);
    s.capture();
    await settle();
    s.sync();
    await settle();
    expect(wa.sent()).toEqual(expected);
    expect(s.owed()).toEqual([]);
  });

  it('sends nothing before a connection is ready, and nothing to a group off the whitelist', async () => {
    const s = setup();
    const wa = fakeSock();
    s.capture('OLD', 'removed@g.us');
    s.capture();
    await settle();
    expect(wa.sent()).toEqual([]);
    s.reactor.connect(wa.sock, [G]);
    await settle();
    expect(wa.sent()).toEqual(['A1⏳']);
  });

  it('retries a refused reaction later, without holding up other messages', async () => {
    const s = setup();
    const wa = fakeSock();
    wa.relayMessage.mockRejectedValueOnce(new Error('Server rejected the message'));
    s.capture('BAD');
    s.capture('GOOD');
    s.reactor.connect(wa.sock, [G]);
    await settle();
    expect(wa.sent()).toEqual(['BAD⏳', 'GOOD⏳']);

    s.reactor.kick();
    await settle();
    expect(wa.sent()).toHaveLength(2);

    s.clock.at += 60_000;
    s.reactor.kick();
    await settle();
    expect(wa.sent()).toEqual(['BAD⏳', 'GOOD⏳', 'BAD⏳']);
  });

  it('resends on the next connection what a disconnect cut off, however often that happens', async () => {
    const s = setup();
    s.capture();
    for (let i = 0; i < 10; i++) {
      const wa = fakeSock();
      wa.relayMessage.mockImplementation(async () => {
        wa.ws.isOpen = false;
        throw new Error('Connection Closed');
      });
      s.reactor.connect(wa.sock, [G]);
      await settle();
      expect(wa.sent()).toEqual(['A1⏳']);
    }
    const wa = fakeSock();
    s.reactor.connect(wa.sock, [G]);
    await settle();
    expect(wa.sent()).toEqual(['A1⏳']);
  });

  it('recovers from a send that never completes', async () => {
    const s = setup({ sendTimeoutMs: 5 });
    const wa = fakeSock();
    wa.relayMessage.mockReturnValueOnce(new Promise(() => {}));
    s.capture();
    s.reactor.connect(wa.sock, [G]);
    await settle();
    s.clock.at += 60_000;
    s.reactor.kick();
    await settle();
    expect(wa.sent()).toEqual(['A1⏳', 'A1⏳']);
  });

  it('finishes after the process stops and the database file is reopened', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'reactions-test-')), 'synced.db');
    const before = setup({}, openDb(file));
    const wa = fakeSock();
    before.reactor.connect(wa.sock, [G]);
    before.capture();
    await settle();
    before.sync();
    before.reactor.stop();
    before.db.close();
    expect(wa.sent()).toEqual(['A1⏳']);

    const after = setup({}, openDb(file));
    const wa2 = fakeSock();
    after.reactor.connect(wa2.sock, [G]);
    await settle();
    expect(wa2.relayMessage.mock.calls[0]![1]).toMatchObject({ reactionMessage: { key: key() } });
    expect(wa2.sent()).toEqual(['A1✅']);
    after.db.close();
  });

  it('leaves neither the media row nor the reaction when the commit is interrupted', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'reactions-test-')), 'synced.db');
    const s = setup({}, openDb(file));
    s.db.exec('BEGIN');
    s.capture();
    expect(s.owed()).toEqual(['A1']);
    s.db.close(); // no COMMIT, as in a crash

    const after = setup({}, openDb(file));
    expect(after.owed()).toEqual([]);
    expect(after.outbox.depth()).toBe(0);
    after.capture();
    expect(after.owed()).toEqual(['A1']);
    expect(after.outbox.depth()).toBe(1);
    after.db.close();
  });

  it('forgets dropped and long-stored messages, but not ones still waiting for Immich', () => {
    const s = setup();
    for (const id of ['QUEUED', 'DROPPED', 'RECENT', 'OLD']) s.capture(id);
    s.outbox.remove(`${G}:DROPPED`);
    s.sync('RECENT');
    s.sync('OLD');
    s.db.prepare('UPDATE synced SET created_at = ? WHERE message_id = ?').run(s.clock.at - 8 * DAY, `${G}:OLD`);
    s.store.prune(s.clock.at - 7 * DAY);
    expect(s.owed()).toEqual(['QUEUED', 'RECENT']);
  });

  it('only logs when the database fails', async () => {
    const s = setup();
    s.db.close();
    expect(() => s.reactor.connect(fakeSock().sock, [G])).not.toThrow();
    await settle();
    expect(s.logger.warn).toHaveBeenCalledWith(expect.anything(), 'reaction pass failed');
  });
});
