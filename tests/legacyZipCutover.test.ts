import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WAMessage } from '@whiskeysockets/baileys';
import AdmZip from 'adm-zip';
import { afterEach, expect, it, vi } from 'vitest';
import { openDb } from '../src/sync/db.ts';
import { DedupStore } from '../src/sync/dedupStore.ts';
import { OutboxStore } from '../src/sync/outboxStore.ts';
import { handleBackfillMessage } from '../src/sync/backfillIngest.ts';
import { createIngest } from '../src/sync/ingest.ts';

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const zipMessage = (id: string, timestamp?: number): WAMessage => ({ key: { id, remoteJid: '111@g.us' }, messageTimestamp: timestamp,
  message: { documentMessage: { fileName: 'export.zip', mimetype: 'application/zip', caption: 'New owner' } } }) as WAMessage;

it.each([[1_700_000_000, false], [undefined, false], [1_700_000_000, true], [undefined, true]] as const)('rejects unreceipted legacy ZIP replay (%s, dropped=%s) and accepts a fresh submission', async (timestamp, dropped) => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-zip-cutover-')); dirs.push(dir);
  const path = join(dir, 'old.db'); const bytes = Buffer.from('legacy exported photo'); const oldFile = join(dir, 'old-media'); writeFileSync(oldFile, bytes);
  let db = openDb(path);
  // This is main's persisted ZIP import contract: a content digest, with no
  // WhatsApp submission ID, no target and group_jid=import.
  db.exec(`CREATE TABLE synced (message_id TEXT PRIMARY KEY, group_jid TEXT NOT NULL, immich_asset_id TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE outbox (message_id TEXT PRIMARY KEY, group_jid TEXT NOT NULL, album_name TEXT NOT NULL,
      file_path TEXT NOT NULL, file_name TEXT NOT NULL, mime_type TEXT NOT NULL, captured_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL, next_try_at INTEGER NOT NULL DEFAULT 0)`);
  db.prepare('INSERT INTO outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(`sha1:${createHash('sha1').update(bytes).digest('hex')}`,
    'import', 'Original owner', oldFile, 'p.jpg', 'image/jpeg', 1, 0, null, 1, 0);
  // The old drain can upload bytes, fail album filing, then drop a missing
  // staged file. No surviving content row proves that a ZIP was never handled.
  if (dropped) db.exec('DELETE FROM outbox');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(2_000_000_000_000);
  new DedupStore(db); new OutboxStore(db); db.close();
  // The cutover must persist, even when routing is enabled only on a later boot.
  clock.mockReturnValue(2_000_000_060_000);
  db = openDb(path); const dedup = new DedupStore(db); const outbox = new OutboxStore(db);
  const zip = new AdmZip(); zip.addFile('p.jpg', bytes);
  const download = vi.fn(async () => zip.toBuffer()); const sendMessage = vi.fn(async () => undefined);
  const deps = { outbox, dedup, captures: outbox, enforceZipCutover: true, targetId: 'bob', outboxDir: join(dir, 'outbox'), defaultAlbum: 'New owner', logger, download: download as never };
  try {
    await handleBackfillMessage({ sendMessage, updateMediaMessage: vi.fn() }, zipMessage('OLD', timestamp), deps);
    expect(download).not.toHaveBeenCalled();
    expect(sendMessage.mock.calls[0]).toEqual(expect.arrayContaining([expect.anything(), expect.objectContaining({ text: expect.stringContaining('fresh ZIP') })]));
    const extract = vi.fn(async (_sock: unknown, message: WAMessage) => ({ messageId: `111@g.us:${message.key.id}`, rawMessageId: message.key.id!,
      groupJid: '111@g.us', groupName: 'Family', kind: 'image' as const, mimeType: 'image/jpeg', fileName: 'live.jpg', timestamp: new Date(1000), buffer: Buffer.from('live photo') }));
    const live = (target: string) => {
      const ingest = createIngest({ ...deps, config: { whitelist: ['111@g.us'], mediaTypes: ['image'], backfill: false, albumMode: 'none' },
        routes: new Map([['111@g.us', { target }]]), extract });
      ingest.setGroups([{ jid: '111@g.us', name: 'Family' }]); return ingest;
    };
    const oldLive = { key: { id: 'OLD-LIVE', remoteJid: '111@g.us' }, messageTimestamp: timestamp } as WAMessage;
    expect(await live('bob').ingest({ updateMediaMessage: vi.fn() }, oldLive)).toBe('skipped-cutover');
    expect(extract).not.toHaveBeenCalled();
    expect(await live('default').ingest({ updateMediaMessage: vi.fn() }, oldLive)).toBe('queued');
    // A known destination can recover even with an old timestamp after losing bytes.
    outbox.remove('111@g.us:OLD-LIVE');
    expect(await live('default').ingest({ updateMediaMessage: vi.fn() }, oldLive)).toBe('queued');
    outbox.remove('111@g.us:OLD-LIVE');
    expect(await live('bob').ingest({ updateMediaMessage: vi.fn() }, { ...oldLive, key: { ...oldLive.key, id: 'FRESH-LIVE' }, messageTimestamp: 2_000_000_002 })).toBe('queued');
    outbox.remove('111@g.us:FRESH-LIVE', 'bob');
    await handleBackfillMessage({ sendMessage, updateMediaMessage: vi.fn() }, zipMessage('NEW', 2_000_000_002), deps);
    expect(download).toHaveBeenCalledOnce();
    expect(db.prepare('SELECT target_id, album_name FROM outbox ORDER BY target_id').all()).toEqual([
      { target_id: 'bob', album_name: 'New owner' }, ...dropped ? [] : [{ target_id: 'default', album_name: 'Original owner' }],
    ]);
  } finally { db.close(); }
});

it('pins a known ZIP album before a failed download and retains it across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zip-album-')); dirs.push(dir);
  const path = join(dir, 'db'); let db = openDb(path);
  let dedup = new DedupStore(db); let outbox = new OutboxStore(db);
  const message = zipMessage('ZIP', 2_000_000_002); delete message.message!.documentMessage!.caption;
  const sock = { sendMessage: vi.fn(async () => undefined), updateMediaMessage: vi.fn() };
  const deps = { captures: outbox, outbox, dedup, targetId: 'alice', enforceZipCutover: true, outboxDir: join(dir, 'outbox'),
    defaultAlbum: 'Original album', logger, download: vi.fn(async () => { throw new Error('download failed'); }) as never };
  try {
    await handleBackfillMessage(sock, message, deps);
    expect(outbox.getCapture('111@g.us:ZIP')).toEqual({ targetId: 'alice', albumName: 'Original album' });
    expect(outbox.depth()).toBe(0);
    db.close(); db = openDb(path); dedup = new DedupStore(db); outbox = new OutboxStore(db);
    const zip = new AdmZip(); zip.addFile('p.jpg', Buffer.from('photo'));
    await handleBackfillMessage(sock, message, { ...deps, captures: outbox, outbox, dedup, defaultAlbum: 'Changed album', download: (async () => zip.toBuffer()) as never });
    expect(outbox.due(Date.now(), 10)[0]).toMatchObject({ targetId: 'alice', albumName: 'Original album' });
  } finally { db.close(); }
});
