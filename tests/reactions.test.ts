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
import { AWAIT_SERVER_ACK, createReactor, ReactionStore, startReactions, type ReactionEmojis, type ReactorDeps } from '../src/sync/reactions.ts';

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

function setup(
  { emojis = { captured: '⏳', stored: '✅' }, ...deps }: Partial<ReactorDeps> & { emojis?: ReactionEmojis } = {},
  db: Database.Database = openDb(':memory:'),
) {
  const dedup = new DedupStore(db);
  const outbox = new OutboxStore(db);
  const store = new ReactionStore(db, emojis);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const clock = { at: Date.now() };
  const reactor = createReactor({
    store,
    logger,
    now: () => clock.at,
    intervalMs: 5,
    ...deps,
  });
  stops.push(reactor.stop);
  const capture = (id = 'A1', jid = G) => {
    outbox.enqueue({
      messageId: `${jid}:${id}`,
      groupJid: jid,
      albumName: '',
      filePath: '/nowhere',
      fileName: 'a.jpg',
      mimeType: 'image/jpeg',
      capturedAt: 1,
      createdAt: 1,
    });
    reactor.track(`${jid}:${id}`, key(id, jid));
  };
  const sync = (id = 'A1') => {
    const row = outbox.due(Date.now(), 100).find((r) => r.messageId === `${G}:${id}`)!;
    outbox.markSyncedAndRemove(row, 'asset', 'created');
    reactor.stored(row.messageId);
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
      onSynced: s.reactor.stored,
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
      onSynced: s.reactor.stored,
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

    await settle();
    expect(wa.sent()).toHaveLength(2);

    s.clock.at += 60_000;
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

  it('starts nothing else on a connection while a send on it is outstanding', async () => {
    const s = setup();
    const wa = fakeSock();
    let accept!: () => void;
    wa.relayMessage.mockReturnValueOnce(new Promise<void>((resolve) => (accept = resolve)));
    s.capture('A1');
    s.capture('A2');
    s.reactor.connect(wa.sock, [G]);
    await settle();
    s.clock.at += DAY;
    await settle();
    expect(wa.sent()).toEqual(['A1⏳']);

    s.reactor.stop();
    accept();
    await settle();
    expect(wa.sent()).toEqual(['A1⏳']);
  });

  it('moves on to a new connection when a send on the old one never settles', async () => {
    const s = setup();
    const old = fakeSock();
    let fail!: (err: Error) => void;
    old.relayMessage.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    s.capture('A1');
    s.capture('A2');
    s.reactor.connect(old.sock, [G]);
    await settle();
    const wa = fakeSock();
    s.reactor.connect(wa.sock, [G]);
    await settle();
    expect(wa.sent()).toEqual(['A1⏳', 'A2⏳']);

    // The late failure must not make the new connection send anything again.
    fail(new Error('Connection Closed'));
    await settle();
    s.clock.at += DAY;
    await settle();
    expect(wa.sent()).toHaveLength(2);
    expect(old.sent()).toEqual(['A1⏳']);
  });

  it('keeps the retry time of a new connection when a send on the old one succeeds late', async () => {
    const s = setup();
    const old = fakeSock();
    let accept!: () => void;
    old.relayMessage.mockReturnValueOnce(new Promise<void>((resolve) => (accept = resolve)));
    s.capture();
    s.reactor.connect(old.sock, [G]);
    await settle();
    s.sync();
    const wa = fakeSock();
    wa.relayMessage.mockRejectedValue(new Error('Server rejected the message'));
    s.reactor.connect(wa.sock, [G]);
    await settle();
    accept();
    await settle();
    expect(wa.sent()).toEqual(['A1✅']);
  });

  it('serves a retry that is due before newer messages', async () => {
    const s = setup();
    const wa = fakeSock();
    wa.relayMessage.mockRejectedValueOnce(new Error('Server rejected the message'));
    // New messages keep coming for as long as anything is sent.
    let n = 0;
    s.reactor.connect(wa.sock, [G]);
    s.capture('RETRY');
    await settle();
    s.clock.at += 60_000;
    wa.relayMessage.mockImplementation(async () => {
      s.clock.at += 1;
      if (++n < 20) s.capture(`N${n}`);
    });
    s.capture('N0');
    await expect.poll(() => n).toBeGreaterThanOrEqual(20);
    expect(wa.sent().indexOf('RETRY⏳', 1)).toBeLessThan(3);
  });

  it('cancels a captured reaction when the upload finishes while it is being prepared', async () => {
    const s = setup();
    const wa = fakeSock();
    const written: string[] = [];
    let prepared: Promise<unknown> = Promise.resolve();
    // As Baileys does: look up who to send to, then run the last check.
    wa.relayMessage.mockImplementation(async (_jid, message) => {
      await prepared;
      s.reactor.checkOutgoing(message as never);
      written.push((message as { reactionMessage: { text: string } }).reactionMessage.text);
    });
    let release!: (_?: unknown) => void;
    prepared = new Promise((resolve) => (release = resolve));
    s.reactor.connect(wa.sock, [G]);
    s.capture();
    await settle();
    s.sync();
    release();
    await settle();
    // Without waiting for a retry time.
    expect(written).toEqual(['✅']);
  });

  it('refuses at the last moment what is out of date, also when a device asks for it again', async () => {
    const s = setup();
    const message = (text: string, id = 'A1', jid = G) => ({ reactionMessage: { key: key(id, jid), text } });
    s.capture();
    expect(() => s.reactor.checkOutgoing(message('⏳'))).toThrow('whitelist');
    const wa = fakeSock();
    s.reactor.connect(wa.sock, [G]);
    expect(() => s.reactor.checkOutgoing(message('⏳'))).not.toThrow();
    expect(() => s.reactor.checkOutgoing(message('⏳', 'A1', 'other@g.us'))).toThrow('whitelist');
    s.sync();
    expect(() => s.reactor.checkOutgoing(message('⏳'))).toThrow('no longer queued');
    expect(() => s.reactor.checkOutgoing(message('✅'))).not.toThrow();
    s.reactor.setGroups(wa.sock, []);
    expect(() => s.reactor.checkOutgoing(message('✅'))).toThrow('whitelist');
    expect(() => s.reactor.checkOutgoing({ conversation: 'summary' })).not.toThrow();
  });

  it('shows nothing once the seven days are over, even between cleanups', async () => {
    const s = setup();
    const wa = fakeSock();
    s.reactor.connect(wa.sock, []);
    s.capture();
    s.sync();
    await settle();
    s.clock.at += 7 * DAY + 1000;
    vi.spyOn(s.store, 'tidy').mockImplementationOnce(() => {}); // the hourly one
    s.reactor.setGroups(wa.sock, [G]);
    await settle();
    expect(wa.sent()).toEqual([]);
    expect(s.owed()).toEqual([]);
  });

  it.each([
    [{ stored: '✅' }, 'captured'],
    [{ captured: '⏳' }, 'stored'],
  ])('clears a backlog that needs nothing in one step when only %o is set', async (emojis, stage) => {
    const before = setup();
    for (let i = 0; i < 100; i++) before.capture(`A${i}`);
    if (stage === 'stored') for (let i = 0; i < 100; i++) before.sync(`A${i}`);
    before.reactor.stop();

    // Reopened with another setting. Not through connect, which cleans up first.
    const store = new ReactionStore(before.db, emojis);
    const single = [vi.spyOn(store, 'remove'), vi.spyOn(store, 'awaitStored')];
    const tidy = vi.spyOn(store, 'tidy');
    expect(store.next(before.clock.at, [G])).toBeNull();
    expect(tidy).toHaveBeenCalledTimes(1);
    for (const spy of single) expect(spy).not.toHaveBeenCalled();
    expect(before.owed()).toHaveLength(stage === 'stored' ? 0 : 100);

    if (stage === 'captured') {
      // New ones do not even need that.
      store.add(`${G}:NEW`, key('NEW'), before.clock.at);
      expect(store.next(before.clock.at, [G])).toBeNull();
      expect(tidy).toHaveBeenCalledTimes(1);
    }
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

  it('sends stored for an upload recorded just before a crash', async () => {
    const s = setup();
    const wa = fakeSock();
    s.reactor.connect(wa.sock, [G]);
    s.capture();
    await settle();
    s.outbox.markSyncedAndRemove(s.outbox.due(Date.now(), 1)[0]!, 'asset', 'created');
    s.reactor.connect(wa.sock, [G]);
    await settle();
    expect(wa.sent()).toEqual(['A1⏳', 'A1✅']);
  });

  it.each(['stored', 'dropped'])('never shows captured for a message already %s', async (how) => {
    const s = setup({ emojis: { captured: '⏳' } });
    const wa = fakeSock();
    s.reactor.connect(wa.sock, [G]);
    // After connect, so that only the choice of the next reaction can catch it.
    s.capture();
    if (how === 'stored') s.sync();
    else s.outbox.remove(`${G}:A1`);
    await settle();
    expect(wa.sent()).toEqual([]);
    expect(s.owed()).toEqual([]);
  });

  it('stops at once in a group that leaves the whitelist', async () => {
    const s = setup();
    const wa = fakeSock();
    s.reactor.connect(wa.sock, [G]);
    s.reactor.setGroups(fakeSock().sock, ['other@g.us']); // a replaced connection has no say
    s.capture('A1');
    await settle();
    s.reactor.setGroups(wa.sock, []);
    s.capture('A2');
    await settle();
    expect(wa.sent()).toEqual(['A1⏳']);
  });

  it('checks once for a burst of captures, and never rereads what waits for Immich', async () => {
    const s = setup({ intervalMs: DAY });
    const wa = fakeSock();
    const next = vi.spyOn(s.store, 'next');
    const tidy = vi.spyOn(s.store, 'tidy');
    s.reactor.connect(wa.sock, [G]);
    await settle();
    tidy.mockClear();
    for (let i = 0; i < 50; i++) s.capture(`A${i}`);
    await settle();
    expect(wa.sent()).toHaveLength(50);
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM reaction_queue WHERE next_try_at IS NULL').get()).toEqual({ n: 50 });

    next.mockClear();
    for (let i = 0; i < 50; i++) s.reactor.stored('unknown');
    await settle();
    expect(next).toHaveBeenCalledTimes(1);
    expect(tidy).not.toHaveBeenCalled();
  });

  it('forgets dropped and long-stored messages, but not ones still waiting for Immich', () => {
    const s = setup();
    for (const id of ['QUEUED', 'DROPPED', 'RECENT', 'OLD']) s.capture(id);
    s.outbox.remove(`${G}:DROPPED`);
    s.sync('RECENT');
    s.sync('OLD');
    s.db.prepare('UPDATE synced SET created_at = ? WHERE message_id = ?').run(s.clock.at - 8 * DAY, `${G}:OLD`);
    s.store.tidy(s.clock.at);
    expect(s.owed()).toEqual(['QUEUED', 'RECENT']);
  });

  it('only logs when the database fails', async () => {
    const s = setup();
    s.db.close();
    expect(() => s.reactor.connect(fakeSock().sock, [G])).not.toThrow();
    await settle();
    expect(s.logger.warn).toHaveBeenCalledWith(expect.anything(), 'reaction pass failed');
    expect(() => s.reactor.stored('A1')).not.toThrow();
  });

  it('turns itself off, without throwing, when its table cannot be created', () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const db = openDb(':memory:');
    db.pragma('query_only = ON');
    expect(startReactions(db, { captured: '⏳' }, logger)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(startReactions(db, {}, logger)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledOnce();
  });
});
