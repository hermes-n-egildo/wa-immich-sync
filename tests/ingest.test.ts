import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { WAMessage } from '@whiskeysockets/baileys';
import { openDb } from '../src/sync/db.ts';
import { DedupStore } from '../src/sync/dedupStore.ts';
import { OutboxStore } from '../src/sync/outboxStore.ts';
import { createIngest } from '../src/sync/ingest.ts';
import { ReactionStore } from '../src/sync/reactions.ts';
import type { AppConfig, MediaItem } from '../src/types.ts';

vi.mock('../src/sync/staging.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/sync/staging.ts')>();
  return { ...actual, stageFile: vi.fn(actual.stageFile) };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

const GROUP = { jid: 'g@g.us', name: 'Daycare' };

const config: AppConfig = {
  whitelist: ['Daycare'],
  mediaTypes: ['image', 'video'],
  backfill: false,
  albumMode: 'per-group',
};

const msg = (id = 'A1'): WAMessage =>
  ({ key: { remoteJid: 'g@g.us', id }, message: { imageMessage: {} } }) as WAMessage;

const item = (id = 'A1'): MediaItem => ({
  messageId: `g@g.us:${id}`,
  rawMessageId: id,
  groupJid: 'g@g.us',
  groupName: 'Daycare',
  kind: 'image',
  mimeType: 'image/jpeg',
  fileName: `IMG-${id}.jpg`,
  timestamp: new Date('2026-07-28T08:28:06.000Z'),
  buffer: Buffer.from('photo-bytes'),
});

interface SetupOpts {
  config?: Partial<AppConfig>;
  stageRetries?: number;
  onCaptureFailed?: (info: { messageId: string; groupJid: string; error: string }) => void;
  /** Replaces the real OutboxStore, for forcing an enqueue failure. */
  outboxOverride?: { has: (id: string) => boolean; enqueue: (item: never) => void };
}

function setup(opts: SetupOpts | Partial<AppConfig> = {}) {
  // Keep the old call shape working: every existing test passes a bare
  // Partial<AppConfig>, and none of them sets any SetupOpts key.
  const o: SetupOpts =
    'config' in opts || 'stageRetries' in opts || 'onCaptureFailed' in opts || 'outboxOverride' in opts
      ? (opts as SetupOpts)
      : { config: opts as Partial<AppConfig> };

  const db = openDb(':memory:');
  const dedup = new DedupStore(db);
  const outbox = new OutboxStore(db);
  const dir = mkdtempSync(join(tmpdir(), 'ingest-test-'));
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const sock = { sendMessage: vi.fn(async () => undefined), updateMediaMessage: vi.fn() };
  const extract = vi.fn(async () => item());
  const trackReaction = vi.fn();

  const ing = createIngest({
    config: { ...config, ...o.config },
    dedup,
    outbox: (o.outboxOverride ? { ...o.outboxOverride, hasAnyTarget: o.outboxOverride.has, getCapture: outbox.getCapture.bind(outbox), claimCapture: outbox.claimCapture.bind(outbox) } : outbox) as never,
    outboxDir: dir,
    logger,
    extract: extract as never,
    stageRetries: o.stageRetries,
    onCaptureFailed: o.onCaptureFailed,
    trackReaction,
  });
  ing.setGroups([GROUP]);
  return { ing, db, outbox, dedup, dir, logger, sock, extract, trackReaction };
}

describe('ingest', () => {
  it('skips messages from non-whitelisted groups without extracting', async () => {
    const { ing, extract, sock } = setup();
    const foreign = { key: { remoteJid: 'other@g.us', id: 'X' } } as WAMessage;
    expect(await ing.ingest(sock as never, foreign)).toBe('skipped-not-whitelisted');
    expect(extract).not.toHaveBeenCalled();
  });

  it('skips an already-synced message before downloading', async () => {
    const { ing, dedup, extract, sock } = setup();
    dedup.markDone('g@g.us:A1', 'g@g.us', 'asset-1', 'created');
    expect(await ing.ingest(sock as never, msg())).toBe('skipped-dedup');
    expect(extract).not.toHaveBeenCalled();
  });

  it('skips a message already sitting in the outbox', async () => {
    const { ing, outbox, extract, sock } = setup();
    outbox.enqueue({
      messageId: 'g@g.us:A1',
      groupJid: 'g@g.us',
      albumName: 'Daycare',
      filePath: '/tmp/x',
      fileName: 'IMG-A1.jpg',
      mimeType: 'image/jpeg',
      capturedAt: 1,
      createdAt: 1,
    });
    expect(await ing.ingest(sock as never, msg())).toBe('skipped-dedup');
    expect(extract).not.toHaveBeenCalled();
  });

  it('skips when the message carries no media', async () => {
    const { ing, sock, extract, logger } = setup();
    extract.mockResolvedValueOnce(null as never);
    expect(await ing.ingest(sock as never, msg())).toBe('skipped-no-media');
    // The diagnostic is the point: an unsupported type (an image sent as a
    // document) is otherwise indistinguishable from a plain text message.
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'g@g.us:A1', contentKeys: ['imageMessage'] }),
      'skipped-no-media',
    );
  });

  it('writes the bytes to disk and queues a row', async () => {
    const { ing, outbox, sock } = setup();
    expect(await ing.ingest(sock as never, msg())).toBe('queued');

    const rows = outbox.due(Date.now(), 10);
    expect(rows).toHaveLength(1);
    // Assert the whole row: fileName and mimeType are adjacent same-typed
    // arguments, so a swap must not pass.
    expect(rows[0]).toEqual({
      messageId: 'g@g.us:A1',
      groupJid: 'g@g.us',
      albumName: 'Daycare',
      filePath: rows[0]!.filePath,
      fileName: 'IMG-A1.jpg',
      mimeType: 'image/jpeg',
      capturedAt: new Date('2026-07-28T08:28:06.000Z').getTime(),
      createdAt: rows[0]!.createdAt,
      attempts: 0,
      lastError: null,
      nextTryAt: 0,
    });
    expect(readFileSync(rows[0]!.filePath).toString()).toBe('photo-bytes');
  });

  it('defaults the single album name to "WhatsApp"', async () => {
    const { ing, outbox, sock } = setup({ albumMode: 'single' });
    await ing.ingest(sock as never, msg());
    expect(outbox.due(Date.now(), 10)[0]!.albumName).toBe('WhatsApp');
  });

  it('deletes the staged file when the row insert fails', async () => {
    const { ing, dir, sock, logger } = setup();
    // Nothing will ever reference bytes whose row never landed.
    vi.spyOn(OutboxStore.prototype, 'enqueue').mockImplementationOnce(() => {
      throw new Error('boom');
    });

    expect(await ing.ingest(sock as never, msg())).toBe('error');
    expect(readdirSync(dir).filter((f) => f !== 'tmp')).toEqual([]);
    expect(logger.error).toHaveBeenCalled();
  });

  it('lets a failure from the media download propagate to the caller', async () => {
    const { ing, sock, extract } = setup();
    // index.ts catches per message; ingest must not convert this into a
    // successful-looking outcome.
    extract.mockRejectedValueOnce(new Error('download timed out') as never);
    await expect(ing.ingest(sock as never, msg())).rejects.toThrow('download timed out');
  });

  it('records an empty album name when albumMode is "none"', async () => {
    const { ing, outbox, sock } = setup({ albumMode: 'none' });
    await ing.ingest(sock as never, msg());
    expect(outbox.due(Date.now(), 10)[0]!.albumName).toBe('');
  });

  it('uses the single album name when albumMode is "single"', async () => {
    const { ing, outbox, sock } = setup({ albumMode: 'single', singleAlbumName: 'WhatsApp' });
    await ing.ingest(sock as never, msg());
    expect(outbox.due(Date.now(), 10)[0]!.albumName).toBe('WhatsApp');
  });

  it('hands a queued message over for its reaction', async () => {
    const { ing, sock, trackReaction } = setup();
    expect(await ing.ingest(sock as never, msg())).toBe('queued');
    expect(trackReaction).toHaveBeenCalledExactlyOnceWith('g@g.us:A1', { remoteJid: 'g@g.us', id: 'A1' });
  });

  it('still queues the media when the reaction cannot be recorded', async () => {
    const { ing, db, outbox, sock, trackReaction } = setup();
    const reactions = new ReactionStore(db, { captured: '⏳' });
    let error: unknown;
    // A really full database: SQLite then rolls back the open transaction, not
    // just the failed statement.
    trackReaction.mockImplementation((id: string, key: object) => {
      db.pragma(`max_page_count = ${db.pragma('page_count', { simple: true })}`);
      try {
        reactions.add(id, { ...key, participant: 'x'.repeat(1_000_000) }, 1);
      } catch (err) {
        error = err;
        throw err;
      }
    });
    expect(await ing.ingest(sock as never, msg())).toBe('queued');
    expect(error).toMatchObject({ code: 'SQLITE_FULL' });
    const row = outbox.due(Date.now(), 10)[0]!;
    expect(row.messageId).toBe('g@g.us:A1');
    expect(existsSync(row.filePath)).toBe(true);
  });

  it('reports error and queues nothing when staging fails', async () => {
    const db = openDb(':memory:');
    const dedup = new DedupStore(db);
    const outbox = new OutboxStore(db);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const sock = { sendMessage: vi.fn(), updateMediaMessage: vi.fn() };
    const ing = createIngest({
      config,
      dedup,
      outbox,
      // A path under a regular file can never be created as a directory.
      // NOTE: __filename is not defined in TypeScript ESM; import.meta.filename
      // (Node 22+) is the ESM equivalent and points at this test file itself,
      // which is guaranteed to be a regular file.
      outboxDir: join(import.meta.filename, 'not-a-dir'),
      logger,
      extract: (async () => item()) as never,
    });
    ing.setGroups([GROUP]);

    expect(await ing.ingest(sock as never, msg())).toBe('error');
    expect(outbox.depth()).toBe(0);
  });
});

describe('ingest staging failures', () => {
  it('retries a transient staging failure and still queues the media', async () => {
    const staging = await import('../src/sync/staging.ts');
    const spy = vi.spyOn(staging, 'stageFile');
    spy.mockRejectedValueOnce(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));

    const { ing, outbox, sock } = setup({ stageRetries: 3 });
    const outcome = await ing.ingest(sock as never, msg());

    expect(outcome).toBe('queued');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(outbox.has('g@g.us:A1')).toBe(true);
    spy.mockRestore();
  });

  it('reports a capture failure once every retry is exhausted', async () => {
    const staging = await import('../src/sync/staging.ts');
    const spy = vi
      .spyOn(staging, 'stageFile')
      .mockRejectedValue(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));

    const onCaptureFailed = vi.fn();
    const { ing, outbox, sock } = setup({ onCaptureFailed, stageRetries: 1 });
    const outcome = await ing.ingest(sock as never, msg());

    expect(outcome).toBe('error');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(outbox.has('g@g.us:A1')).toBe(false);
    expect(onCaptureFailed).toHaveBeenCalledTimes(1);
    expect(onCaptureFailed.mock.calls[0][0]).toMatchObject({
      messageId: 'g@g.us:A1',
      groupJid: 'g@g.us',
    });
    expect(onCaptureFailed.mock.calls[0][0].error).toContain('ENOSPC');
    spy.mockRestore();
  });

  it('does not retry an enqueue failure, and reports it', async () => {
    const onCaptureFailed = vi.fn();
    const { ing, sock } = setup({
      onCaptureFailed,
      outboxOverride: {
        has: () => false,
        enqueue: () => {
          throw new Error('NOT NULL constraint failed: outbox.captured_at');
        },
      },
    });
    expect(await ing.ingest(sock as never, msg())).toBe('error');
    expect(onCaptureFailed).toHaveBeenCalledTimes(1);
  });

  it('does not let a throwing onCaptureFailed escape ingest', async () => {
    const staging = await import('../src/sync/staging.ts');
    const spy = vi.spyOn(staging, 'stageFile').mockRejectedValue(new Error('ENOSPC'));
    const { ing, sock } = setup({
      stageRetries: 0,
      onCaptureFailed: () => {
        throw new Error('alerter exploded');
      },
    });
    await expect(ing.ingest(sock as never, msg())).resolves.toBe('error');
    spy.mockRestore();
  });
});

describe('whitelist changes during capture', () => {
  it('does not stage or react when the group is excluded during download', async () => {
    const { ing, sock, extract, outbox, dir, db, trackReaction } = setup();
    try {
      extract.mockImplementationOnce(async () => {
        ing.setGroups([]);
        return item();
      });
      expect(await ing.ingest(sock, msg())).toBe('skipped-not-whitelisted');
      expect(outbox.has('g@g.us:A1')).toBe(false);
      expect(readdirSync(dir, { recursive: true }).filter((entry) => entry !== 'tmp')).toEqual([]);
      expect(trackReaction).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it('removes staged bytes without queueing or reacting if the group is excluded during the write', async () => {
    const { ing, sock, outbox, dir, db, trackReaction } = setup();
    const staging = await import('../src/sync/staging.ts');
    const actual = await vi.importActual<typeof staging>('../src/sync/staging.ts');
    vi.mocked(staging.stageFile).mockImplementationOnce(async (...args) => {
      const path = await actual.stageFile(...args);
      ing.setGroups([]);
      return path;
    });
    try {
      expect(await ing.ingest(sock, msg())).toBe('skipped-not-whitelisted');
      expect(outbox.has('g@g.us:A1')).toBe(false);
      expect(readdirSync(dir, { recursive: true }).filter((entry) => entry !== 'tmp')).toEqual([]);
      expect(trackReaction).not.toHaveBeenCalled();
    } finally { db.close(); }
  });
});

it('serializes duplicate cleanup and staging while unrelated messages can still queue', async () => {
  const { ing, sock, extract, outbox, db } = setup();
  const fs = await import('node:fs/promises');
  const actualFs = await vi.importActual<typeof fs>('node:fs/promises');
  const staging = await import('../src/sync/staging.ts');
  const actualStaging = await vi.importActual<typeof staging>('../src/sync/staging.ts');
  vi.mocked(staging.stageFile).mockClear();
  let cleanupStarted = false;
  let release!: () => void;
  vi.mocked(fs.rm).mockImplementationOnce(async (...args) => {
    cleanupStarted = true;
    await new Promise<void>((resolve) => { release = resolve; });
    await actualFs.rm(...args);
  });
  vi.mocked(staging.stageFile).mockImplementationOnce(async (...args) => {
    const path = await actualStaging.stageFile(...args);
    ing.setGroups([]);
    return path;
  });
  const first = ing.ingest(sock, msg());
  let duplicate: ReturnType<typeof ing.ingest> | undefined;
  try {
    await expect.poll(() => cleanupStarted).toBe(true);
    ing.setGroups([GROUP]);
    extract.mockResolvedValueOnce(item('C'));
    expect(await ing.ingest(sock, msg('C'))).toBe('queued');
    duplicate = ing.ingest(sock, msg());
    await new Promise((resolve) => setImmediate(resolve));
    // Duplicate downloads may finish, but cannot write a path cleanup still owns.
    expect(extract).toHaveBeenCalledTimes(3);
    expect(staging.stageFile).toHaveBeenCalledTimes(2);
    release();
    expect(await first).toBe('skipped-not-whitelisted');
    expect(await duplicate).toBe('queued');
    const row = outbox.due(Date.now(), 10).find((r) => r.messageId === 'g@g.us:A1')!;
    expect(readFileSync(row.filePath).toString()).toBe('photo-bytes');
  } finally {
    release?.();
    await Promise.allSettled([first, ...(duplicate ? [duplicate] : [])]);
    db.close();
  }
});

it('releases the per-message capture lock after an extractor failure', async () => {
  const { ing, sock, extract, db } = setup();
  try {
    extract.mockRejectedValueOnce(new Error('Connection Closed'));
    const first = ing.ingest(sock, msg());
    const next = ing.ingest(sock, msg());
    await expect(first).rejects.toThrow('Connection Closed');
    expect(await next).toBe('queued');
  } finally { db.close(); }
});

it('allows a usable duplicate to queue while the original download remains stalled', async () => {
  const { ing, sock, extract, db, outbox } = setup();
  let release!: () => void;
  extract.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(item()); }));
  const stalled = ing.ingest(sock, msg());
  let duplicate: ReturnType<typeof ing.ingest> | undefined;
  try {
    await expect.poll(() => typeof release).toBe('function');
    duplicate = ing.ingest(sock, msg());
    await expect.poll(() => outbox.has('g@g.us:A1'), { timeout: 500 }).toBe(true);
    expect(await duplicate).toBe('queued');
    release();
    expect(await stalled).toBe('skipped-dedup');
  } finally {
    release?.();
    await Promise.allSettled([stalled, ...(duplicate ? [duplicate] : [])]);
    db.close();
  }
});
