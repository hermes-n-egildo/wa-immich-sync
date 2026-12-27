import { EventEmitter } from 'node:events';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WAMessage } from '@whiskeysockets/baileys';
import { openDb } from '../src/sync/db.ts';
import { DedupStore } from '../src/sync/dedupStore.ts';
import { startDrain } from '../src/sync/drain.ts';
import { createIngest } from '../src/sync/ingest.ts';
import { OutboxStore } from '../src/sync/outboxStore.ts';
import { createReactor, ReactionStore, startReactions, type ReactionEmojis, type ReactorDeps } from '../src/sync/reactions.ts';

const G = 'g@g.us';
const DAY = 24 * 60 * 60_000;
const key = (id = 'A1', remoteJid = G) => ({ remoteJid, id, fromMe: false, participant: 'sender@lid' });

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function fakeSock() {
  const ws = Object.assign(new EventEmitter(), { isOpen: true });
  const relayMessage = vi.fn(async (..._a: unknown[]): Promise<unknown> => 'id');
  /** The server accepts whatever relayMessage manages to send. */
  const send = async (jid: unknown, message: unknown, opts: { messageId: string }) => {
    await relayMessage(jid, message, opts);
    ws.emit('CB:ack,class:message', { attrs: { id: opts.messageId } });
  };
  /** Every reaction sent, as "message id + emoji". */
  const sent = () =>
    relayMessage.mock.calls.map(([, m]) => {
      const r = (m as { reactionMessage: { key: { id: string }; text: string } }).reactionMessage;
      return r.key.id + r.text;
    });
  return { ws, relayMessage, sent, sock: { ws, relayMessage: send } as never };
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
  const { connect } = reactor;
  /** Most tests are not about catching up, so there it has already happened. */
  reactor.connect = (sock, jids) => {
    reactor.caughtUp(sock);
    connect(sock, jids);
  };
  const capture = (id = 'A1', jid = G) => {
    outbox.enqueue({
      messageId: `${jid}:${id}`,
      groupJid: jid,
      albumName: '',
      filePath: '/nowhere',
      fileName: 'a.jpg',
      mimeType: 'image/jpeg',
      capturedAt: 1,
      createdAt: clock.at,
    });
    reactor.track(`${jid}:${id}`, key(id, jid));
  };
  const sync = (id = 'A1', jid = G) => {
    const row = outbox.due(Date.now(), 100).find((r) => r.messageId === `${jid}:${id}`)!;
    outbox.markSyncedAndRemove(row, 'asset', 'created');
    reactor.stored(row.messageId);
  };
  const owed = () =>
    (db.prepare('SELECT message_id FROM reaction_queue').all() as { message_id: string }[]).map(
      (r) => r.message_id.split(':')[1],
    );
  return { db, dedup, outbox, store, logger, clock, reactor, connect, capture, sync, owed };
}

/** Let the worker run until it has nothing left to do. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** Only that one says explicitly that it is not for a new connection. */
function withoutHourlyCleanup(store: ReactionStore) {
  const tidy = store.tidy.bind(store);
  vi.spyOn(store, 'tidy').mockImplementation((now, after, retryNow) =>
    retryNow === false ? null : tidy(now, after, retryNow),
  );
}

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
      expect.anything(),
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

  it('waits longer after each refusal, up to an hour', async () => {
    const s = setup();
    const wa = fakeSock();
    wa.relayMessage.mockRejectedValue(new Error('refused'));
    s.reactor.connect(wa.sock, [G]);
    s.capture();
    for (let n = 0; n < 9; n++) {
      await expect.poll(() => wa.sent().length).toBe(n + 1);
      await settle();
      const { due } = s.db.prepare('SELECT next_try_at AS due FROM reaction_queue').get() as { due: number };
      const expected = Math.min(30_000 * 2 ** n, 60 * 60_000);
      expect((due - s.clock.at) / expected).toBeGreaterThanOrEqual(0.8);
      expect((due - s.clock.at) / expected).toBeLessThanOrEqual(1.2);
      s.clock.at = due;
    }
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
    expect(wa.sent()[0]).toBe('RETRY⏳');
    expect(wa.sent().slice(1, 3)).toContain('RETRY⏳');
  });

  it('sends stored instead when a device asks for an outdated captured reaction again', () => {
    const s = setup();
    const message = (text: string, id = 'A1') => ({ reactionMessage: { key: key(id), text, senderTimestampMs: 5 } });
    const wa = fakeSock();
    s.reactor.connect(wa.sock, [G]);
    s.capture();
    s.capture('A2');
    expect(s.reactor.updateOutgoing(message('⏳'))).toEqual(message('⏳'));
    s.sync();
    expect(s.reactor.updateOutgoing(message('⏳'))).toEqual(message('✅'));
    expect(s.reactor.updateOutgoing(message('⏳', 'A2'))).toEqual(message('⏳', 'A2'));
    for (const other of [message('✅'), { conversation: 'summary' }]) expect(s.reactor.updateOutgoing(other)).toBe(other);
    // Off the whitelist, never promote or replay a stale captured reaction.
    s.reactor.setGroups(wa.sock, ['other@g.us']);
    expect(s.reactor.updateOutgoing(message('⏳'))).toEqual(message(''));
    expect(s.reactor.updateOutgoing(message('⏳', 'A2'))).toEqual(message('', 'A2'));
    const summary = { conversation: 'backfill summary' };
    expect(s.reactor.updateOutgoing(summary)).toBe(summary);
    expect(s.reactor.updateOutgoing(message('✅'))).toEqual(message('✅'));
    s.reactor.setGroups(wa.sock, [G]);
    wa.ws.isOpen = false;
    expect(s.reactor.updateOutgoing(message('⏳'))).toEqual(message('⏳'));
    wa.ws.isOpen = true;
    // Never in the way of a send, not even without a database. Then rather none than an old one.
    s.db.close();
    expect(s.reactor.updateOutgoing(message('⏳'))).toEqual(message(''));
  });

  it('sends and records captured, then stored, when the upload finishes while captured is prepared', async () => {
    const s = setup();
    const wa = fakeSock();
    const wire: unknown[] = [];
    let prepared!: () => void;
    const preparing = new Promise<void>((resolve) => (prepared = resolve));
    let first: { reactionMessage: object } | undefined;
    wa.relayMessage.mockImplementation(async (_jid, message) => {
      if (!first) await preparing;
      first ??= message as never;
      // Baileys calls this for a first send too.
      wire.push(s.reactor.updateOutgoing(message as never).reactionMessage!.text);
    });
    s.reactor.connect(wa.sock, [G]);
    s.capture();
    await settle();
    s.sync();
    prepared();
    await settle();
    expect(wire).toEqual(['⏳', '✅']);
    expect(s.logger.info.mock.calls.map(([about]) => (about as { stage: string }).stage)).toEqual(['captured', 'stored']);
    // A member's device asking for that first one again is another matter.
    expect(s.reactor.updateOutgoing(first!).reactionMessage!.text).toBe('✅');
  });

  it('pauses for an hour after the login data failed, also on new connections', async () => {
    const s = setup();
    const wa = fakeSock();
    s.reactor.pause();
    s.reactor.connect(wa.sock, [G]);
    s.capture();
    s.clock.at += 59 * 60_000;
    await settle();
    expect(wa.sent()).toEqual([]);
    s.clock.at += 60_000;
    await settle();
    expect(wa.sent()).toEqual(['A1⏳']);
  });

  it('sends nothing until the connection has caught up', async () => {
    const s = setup();
    const [old, wa] = [fakeSock(), fakeSock()];
    s.capture();
    s.connect(wa.sock, [G]);
    s.reactor.caughtUp(old.sock);
    await settle();
    expect(wa.sent()).toEqual([]);
    s.reactor.caughtUp(wa.sock);
    await settle();
    expect(wa.sent()).toEqual(['A1⏳']);
  });

  it('does not forget a new failure while it makes the old ones due again', async () => {
    const s = setup();
    for (let i = 0; i < 1_200; i++) s.capture(`A${i}`);
    s.db.prepare('UPDATE reaction_queue SET attempts = 3, next_try_at = ? WHERE rowid <= 1100').run(s.clock.at + DAY / 24);
    const wa = fakeSock();
    wa.relayMessage.mockRejectedValue(new Error('refused'));
    s.reactor.connect(wa.sock, [G]);
    await expect.poll(() => wa.sent().length).toBeGreaterThanOrEqual(1_200);
    await settle();
    expect(new Set(wa.sent()).size).toBe(1_200);
    expect(wa.sent()).toHaveLength(1_200);
  });

  it('waits before trying again when it cannot record a failure', async () => {
    const s = setup();
    const wa = fakeSock();
    wa.relayMessage.mockRejectedValue(new Error('refused'));
    const defer = vi.spyOn(s.store, 'defer').mockImplementation(() => {
      throw new Error('database is locked');
    });
    s.reactor.connect(wa.sock, [G]);
    s.capture();
    await settle();
    expect(wa.sent()).toHaveLength(1);
    defer.mockRestore();
    s.clock.at += 30_000;
    await settle();
    expect(wa.sent()).toHaveLength(2);
  });

  it('reuses the same connection while a reaction awaits acknowledgement', async () => {
    const s = setup();
    const wa = fakeSock();
    let finish!: () => void;
    wa.relayMessage.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finish = resolve;
    }));
    s.capture();
    s.reactor.connect(wa.sock, [G]);
    await vi.waitFor(() => expect(wa.sent()).toEqual(['A1⏳']));
    const tidy = vi.spyOn(s.store, 'tidy');
    s.reactor.connect(wa.sock, [G]);
    s.reactor.connect(wa.sock, [G]);
    await settle();
    expect(wa.sent()).toEqual(['A1⏳']);
    expect(tidy).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() =>
      expect(s.db.prepare('SELECT next_try_at FROM reaction_queue').get()).toEqual({ next_try_at: null }),
    );
    s.sync();
    await vi.waitFor(() => expect(wa.sent()).toEqual(['A1⏳', 'A1✅']));
  });

  it('keeps retry backoff when whitelist handling repeats on the same connection', async () => {
    const s = setup();
    const wa = fakeSock();
    wa.relayMessage.mockRejectedValueOnce(new Error('refused'));
    s.capture();
    s.reactor.connect(wa.sock, [G]);
    const due = () => s.db.prepare('SELECT attempts, next_try_at FROM reaction_queue').get();
    await vi.waitFor(() => expect(due()).toMatchObject({ attempts: 1 }));
    const deferred = due() as { attempts: number; next_try_at: number };
    expect(deferred.next_try_at).toBeGreaterThan(s.clock.at);
    s.reactor.connect(wa.sock, [G]);
    await settle();
    expect(due()).toEqual(deferred);
    expect(wa.sent()).toEqual(['A1⏳']);
    s.clock.at = deferred.next_try_at;
    await vi.waitFor(() => expect(wa.sent()).toEqual(['A1⏳', 'A1⏳']));
  });

  it('makes failed reactions due again in steps on a new connection', async () => {
    const s = setup({ intervalMs: DAY });
    for (let i = 0; i < 1_800; i++) s.capture(`A${i}`);
    s.db.prepare('UPDATE reaction_queue SET attempts = 3, next_try_at = ?').run(s.clock.at + DAY / 24);
    const waiting = () =>
      (s.db.prepare('SELECT COUNT(*) AS n FROM reaction_queue WHERE attempts > 0').get() as { n: number }).n;
    const wa = fakeSock();
    wa.relayMessage.mockReturnValue(new Promise(() => {}));
    const left = [];
    const tidy = vi.spyOn(s.store, 'tidy');
    const old = fakeSock();
    s.reactor.connect(old.sock, [G]);
    s.reactor.connect(wa.sock, [G]); // replaced during the first cleanup
    while (waiting() > 0 && left.length < 100) {
      left.push(waiting());
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(waiting()).toBe(0);
    expect(left.length).toBeGreaterThanOrEqual(2);
    await settle();
    expect(tidy).toHaveBeenCalledTimes(1 + 4); // the first cleanup stopped after one step
  });

  it('shows stored without waiting when captured fails after the upload finished', async () => {
    const s = setup();
    const wa = fakeSock();
    let fail!: (err: Error) => void;
    wa.relayMessage.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    s.reactor.connect(wa.sock, [G]);
    s.capture();
    await settle();
    s.sync();
    fail(new Error('Server rejected the message'));
    await settle();
    expect(wa.sent()).toEqual(['A1⏳', 'A1✅']);
  });

  it('leaves captured in place when stored is not shown', () => {
    const s = setup({ emojis: { captured: '⏳' } });
    s.reactor.connect(fakeSock().sock, [G]);
    s.capture();
    s.sync();
    const message = { reactionMessage: { key: key(), text: '⏳' } };
    expect(s.reactor.updateOutgoing(message)).toBe(message);
  });

  it('keeps trying a refused captured reaction after the upload when stored is not shown', async () => {
    const s = setup({ emojis: { captured: '⏳' } });
    const wa = fakeSock();
    wa.relayMessage.mockRejectedValue(new Error('Server rejected the message'));
    s.reactor.connect(wa.sock, [G]);
    s.capture('BEFORE');
    await settle();
    s.sync('BEFORE');
    // The other one is refused only after its upload has finished.
    let fail!: (err: Error) => void;
    wa.relayMessage.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    s.capture('DURING');
    await settle();
    s.sync('DURING');
    fail(new Error('Server rejected the message'));
    await settle();
    expect(wa.sent()).toEqual(['BEFORE⏳', 'DURING⏳']); // not again at once

    wa.relayMessage.mockResolvedValue('id');
    s.clock.at += 60_000;
    await settle();
    expect(wa.sent().slice(2).sort()).toEqual(['BEFORE⏳', 'DURING⏳']);
    expect(s.owed()).toEqual([]);
  });

  it('counts the seven days of captured from the capture, not the upload', async () => {
    const s = setup({ emojis: { captured: '⏳' } });
    s.reactor.connect(fakeSock().sock, []);
    s.capture('A1');
    // In another group, so left alone by next() below. A2 is not uploaded, A3 is.
    s.capture('A2', 'other@g.us');
    s.capture('A3', 'other@g.us');
    s.clock.at += 7 * DAY + 1000;
    vi.spyOn(Date, 'now').mockReturnValue(s.clock.at); // the outbox records when the upload finished
    s.sync('A1');
    s.sync('A3', 'other@g.us');
    vi.mocked(Date.now).mockRestore();
    const tidy = vi.spyOn(s.store, 'tidy').mockReturnValue(null);
    s.reactor.stop();
    expect(s.store.next(s.clock.at, [G])).toBe('tidied');
    expect(s.store.next(s.clock.at, [G])).toBeNull();
    tidy.mockRestore();
    expect(s.owed()).toEqual(['A2', 'A3']);
    s.store.tidy(s.clock.at);
    expect(s.owed()).toEqual([]);
  });

  it('gives up on captured after seven days, but still shows stored later', async () => {
    const s = setup();
    const wa = fakeSock();
    wa.relayMessage.mockRejectedValue(new Error('Server rejected the message'));
    s.reactor.connect(wa.sock, [G]);
    s.capture();
    await settle();
    withoutHourlyCleanup(s.store);
    s.clock.at += 7 * DAY + 1000;
    await settle();
    s.reactor.connect(wa.sock, [G]);
    await settle();
    expect(wa.sent()).toEqual(['A1⏳']);
    wa.relayMessage.mockResolvedValue('id');
    vi.spyOn(Date, 'now').mockReturnValue(s.clock.at); // the outbox records when the upload finished
    s.sync();
    vi.mocked(Date.now).mockRestore();
    await settle();
    expect(wa.sent()).toEqual(['A1⏳', 'A1✅']);
  });

  it('never reads the whole sync history to clean up', () => {
    const s = setup();
    const prepare = vi.spyOn(s.db, 'prepare');
    s.capture(); // an empty queue needs no cleanup
    prepare.mockClear();
    s.store.tidy(s.clock.at);
    const statements = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    const plan = statements.flatMap(
      (sql) => s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split('?').length - 1).fill(0)) as { detail: string }[],
    );
    expect(plan.some(({ detail }) => detail.startsWith('SEARCH s '))).toBe(true);
    // Nor the whole queue: only the rows of this step.
    expect(plan.filter(({ detail }) => /^SCAN (?!\(subquery)/.test(detail))).toEqual([]);
  });

  it('shows nothing once the seven days are over, even between cleanups', async () => {
    const s = setup();
    const wa = fakeSock();
    s.reactor.connect(wa.sock, []);
    s.capture();
    s.sync();
    await settle();
    s.clock.at += 7 * DAY + 1000;
    withoutHourlyCleanup(s.store);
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
    if (stage === 'stored') before.clock.at += 8 * DAY; // until then captured is still owed

    // Reopened with another setting. Not through connect, which cleans up first.
    const store = new ReactionStore(before.db, emojis);
    const single = [vi.spyOn(store, 'remove'), vi.spyOn(store, 'awaitStored')];
    const tidy = vi.spyOn(store, 'tidy');
    expect(store.next(before.clock.at, [G])).toBe('tidied');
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

  it.each(['on connect', 'when it comes across them'])('cleans up a long queue in steps, letting other work go first: %s', async (when) => {
    const s = setup({ intervalMs: DAY });
    s.db.transaction(() => {
      for (let i = 0; i < 2_600; i++) s.store.add(`${G}:A${i}`, key(`A${i}`), s.clock.at); // all dropped
    })();
    const wa = fakeSock();
    if (when !== 'on connect') {
      s.reactor.connect(wa.sock, []);
      vi.spyOn(s.store, 'tidy').mockReturnValueOnce(null);
    }
    const left: number[] = [];
    s.reactor.connect(wa.sock, [G]);
    while (s.owed().length > 0 && left.length < 100) {
      left.push(s.owed().length);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(new Set(left).size).toBeGreaterThanOrEqual(3);
    expect(wa.sent()).toEqual([]);
    // What it woke or left behind is still sent.
    s.capture('NEW');
    await settle();
    expect(wa.sent()).toEqual(['NEW⏳']);
  });

  it('wakes finished uploads all through a long queue', async () => {
    const s = setup({ intervalMs: DAY });
    for (let i = 0; i < 1_200; i++) s.capture(`A${i}`);
    s.db.exec('UPDATE reaction_queue SET next_try_at = NULL');
    s.outbox.markSyncedAndRemove(s.outbox.due(Date.now(), 2_000).at(-1)!, 'asset', 'created');
    const wa = fakeSock();
    s.reactor.connect(wa.sock, [G]);
    await expect.poll(() => wa.sent()).toHaveLength(1);
    expect(wa.sent()[0]).toContain('✅');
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
    const next = fakeSock();
    s.reactor.connect(next.sock, [G]);
    await vi.waitFor(() => expect(next.sent()).toEqual(['A1✅']));
  });

  it('never shows captured for a message the drain gave up on', async () => {
    const s = setup({ emojis: { captured: '⏳' } });
    const wa = fakeSock();
    s.reactor.connect(wa.sock, [G]);
    // After connect, so that only the choice of the next reaction can catch it.
    s.capture();
    s.outbox.remove(`${G}:A1`);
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

  /** A database file with the tables reactions depend on. */
  function dbFile() {
    const file = join(mkdtempSync(join(tmpdir(), 'reactions-test-')), 'synced.db');
    const db = openDb(file);
    new DedupStore(db);
    new OutboxStore(db);
    return { file, db };
  }

  it('turns itself off, without throwing, when its table cannot be created', () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { file, db } = dbFile();
    db.exec('CREATE TABLE reaction_queue_due (x)'); // the name its index needs
    expect(startReactions(file, { captured: '⏳' }, logger)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(startReactions(file, {}, logger)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledOnce();
    db.close();
  });

  it('does not wait for the disk on each write, unlike capture', () => {
    const { file, db } = dbFile();
    const pragma = vi.spyOn(Database.prototype, 'pragma');
    const reactor = startReactions(file, { captured: '⏳' }, { info: vi.fn(), warn: vi.fn() })!;
    const own = pragma.mock.contexts[0] as Database.Database;
    pragma.mockRestore();
    stops.push(reactor.stop);
    expect(own).not.toBe(db);
    expect(own.pragma('synchronous', { simple: true })).toBe(1); // NORMAL
    expect(db.pragma('synchronous', { simple: true })).toBe(2); // FULL

    // Emptying the log into the database file waits too. Leave that to the other connection.
    const log = () => statSync(`${file}-wal`).size / 4096;
    for (let i = 0; i < 1_500; i++) reactor.track(`${G}:A${i}`, key(`A${i}`));
    expect(log()).toBeGreaterThan(2_000);
    const [{ busy, log: pages, checkpointed }] = db.pragma('wal_checkpoint(TRUNCATE)') as [Record<string, number>];
    expect([busy, pages, checkpointed]).toEqual([0, 0, 0]);
    expect(log()).toBe(0);
    reactor.close();
    db.close();
  });

  it('gives up quickly when another process is writing to the database', () => {
    const { file, db } = dbFile();
    const reactor = startReactions(file, { captured: '⏳' }, { info: vi.fn(), warn: vi.fn() })!;
    stops.push(reactor.stop);
    db.exec('BEGIN IMMEDIATE');
    const start = performance.now();
    expect(() => reactor.track(`${G}:A1`, key())).toThrow('locked');
    expect(performance.now() - start).toBeLessThan(1_000);
    db.exec('ROLLBACK');
    expect(() => reactor.track(`${G}:A1`, key())).not.toThrow();
    reactor.close();
    db.close();
  });
});
