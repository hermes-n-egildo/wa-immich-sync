import { expect, it } from 'vitest';
import { openDb } from '../src/sync/db.ts';
import { DedupStore } from '../src/sync/dedupStore.ts';
import { OutboxStore } from '../src/sync/outboxStore.ts';
import { stageIdentity } from '../src/sync/targetSchema.ts';

function legacy() {
  const db = openDb(':memory:');
  db.exec(`CREATE TABLE synced (message_id TEXT PRIMARY KEY, group_jid TEXT NOT NULL,
    immich_asset_id TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL);
    INSERT INTO synced VALUES ('111@g.us:old','111@g.us','asset','created',42);
    CREATE TABLE outbox (message_id TEXT PRIMARY KEY, group_jid TEXT NOT NULL, album_name TEXT NOT NULL,
    file_path TEXT NOT NULL, file_name TEXT NOT NULL, mime_type TEXT NOT NULL, captured_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL, next_try_at INTEGER NOT NULL DEFAULT 0);
    INSERT INTO outbox VALUES ('111@g.us:pending','111@g.us','Family','/saved/file','photo.jpg','image/jpeg',12,3,'failure',23,45);`);
  return db;
}
it('migrates original tables together without changing staged paths, retries or results, and is idempotent', () => {
  const db = legacy();
  try {
    const dedup = new DedupStore(db); const outbox = new OutboxStore(db);
    expect(dedup.has('111@g.us:old')).toBe(true);
    expect(dedup.has('111@g.us:old', 'alice')).toBe(false);
    const rows = outbox.due(100, 5);
    expect(rows[0]).toMatchObject({ filePath: '/saved/file', attempts: 3, lastError: 'failure', nextTryAt: 45 });
    expect(outbox.getCapture('111@g.us:pending')).toEqual({ targetId: 'default', albumName: 'Family' });
    expect(outbox.getCapture('111@g.us:old')).toEqual({ targetId: 'default', albumName: null });
    expect(db.prepare('SELECT target_id, source FROM synced').get()).toEqual({ target_id: 'default', source: 'whatsapp' });
    new DedupStore(db); new OutboxStore(db);
    expect(outbox.depth()).toBe(1); expect(dedup.count()).toBe(1);
    outbox.markSyncedAndRemove(rows[0]!, 'asset2', 'created');
    expect(dedup.count()).toBe(2);
  } finally { db.close(); }
});
it('rolls back all old tables when the second table migration fails', () => {
  const db = legacy();
  try {
    db.exec('CREATE TABLE outbox_before_targets (blocker TEXT)');
    expect(() => new DedupStore(db)).toThrow();
    expect(db.prepare('SELECT * FROM synced').all()).toHaveLength(1);
    expect(db.prepare('PRAGMA table_info(synced)').all()).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'target_id' })]));
    expect(db.prepare('SELECT attempts FROM outbox').get()).toEqual({ attempts: 3 });
  } finally { db.close(); }
});
it('keeps dedup, retry, completion and delete operations scoped to a target', () => {
  const db = openDb(':memory:');
  try {
    const dedup = new DedupStore(db); const outbox = new OutboxStore(db);
    for (const targetId of ['alice', 'bob']) outbox.enqueue({ targetId, messageId: 'same', groupJid: '111@g.us', albumName: 'Family',
      filePath: stageIdentity('same', targetId), fileName: 'photo', mimeType: 'image/jpeg', capturedAt: 10, createdAt: 20 });
    expect(outbox.allFilePaths()[0]).not.toBe(outbox.allFilePaths()[1]);
    outbox.defer('same', 'bad key', 100, 'alice');
    expect(outbox.due(50, 5).map((r) => r.targetId)).toEqual(['bob']);
    outbox.markSyncedAndRemove(outbox.due(50, 5)[0]!, 'bob-asset', 'created');
    expect(dedup.has('same', 'bob')).toBe(true); expect(dedup.has('same', 'alice')).toBe(false);
    expect(outbox.has('same', 'alice')).toBe(true); outbox.remove('same', 'bob'); expect(outbox.depth()).toBe(1);
  } finally { db.close(); }
});
it('rotates fair due selection even when the batch size is one and a target has many old rows', () => {
  const db = openDb(':memory:');
  try {
    new DedupStore(db); const outbox = new OutboxStore(db);
    for (const targetId of ['alice', 'bob']) for (let i = 0; i < 10; i++) outbox.enqueue({ targetId, messageId: String(i), groupJid: '111@g.us',
      albumName: '', filePath: 'file', fileName: 'p', mimeType: 'image/jpeg', capturedAt: 1, createdAt: targetId === 'alice' ? 1 : 100 });
    expect(Array.from({ length: 4 }, () => outbox.due(200, 1)[0]!.targetId)).toEqual(['alice', 'bob', 'alice', 'bob']);
  } finally { db.close(); }
});


it('retains the first destination and resolved album when receipts are claimed again or media rows disappear', () => {
  const db = openDb(':memory:');
  try {
    new DedupStore(db); let outbox = new OutboxStore(db);
    expect(outbox.claimCapture('111@g.us:ZIP', 'alice')).toEqual({ targetId: 'alice', albumName: null });
    expect(outbox.claimCapture('111@g.us:ZIP', 'bob', 'wrong')).toEqual({ targetId: 'alice', albumName: null });
    expect(outbox.claimCapture('111@g.us:ZIP', 'alice', 'Original')).toEqual({ targetId: 'alice', albumName: 'Original' });
    expect(outbox.claimCapture('111@g.us:ZIP', 'alice', 'Changed')).toEqual({ targetId: 'alice', albumName: 'Original' });
    db.prepare('DELETE FROM outbox').run(); db.prepare('DELETE FROM synced').run();
    outbox = new OutboxStore(db);
    expect(outbox.getCapture('111@g.us:ZIP')).toEqual({ targetId: 'alice', albumName: 'Original' });
  } finally { db.close(); }
});

it('excludes active targets before limiting a drain batch', () => {
  const db = openDb(':memory:');
  try {
    new DedupStore(db); const outbox = new OutboxStore(db);
    for (const targetId of ['alice', 'bob']) outbox.enqueue({ targetId, messageId: targetId, groupJid: 'import',
      albumName: '', filePath: 'file', fileName: 'p', mimeType: 'image/jpeg', capturedAt: 1, createdAt: 1 });
    expect(outbox.due(100, 1, ['alice']).map((r) => r.targetId)).toEqual(['bob']);
    expect(outbox.getCapture('bob')).toBeUndefined();
  } finally { db.close(); }
});
