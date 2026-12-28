import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { openDb } from '../src/sync/db.ts';
import { DedupStore } from '../src/sync/dedupStore.ts';
import { OutboxStore } from '../src/sync/outboxStore.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const directory = () => { const dir = mkdtempSync(join(tmpdir(), 'status-cli-')); dirs.push(dir); return dir; };
const status = (dir: string) => execFileSync(process.execPath, [resolve('node_modules/tsx/dist/cli.mjs'), 'scripts/status.ts'], {
  env: { ...process.env, DEDUP_DB: join(dir, 'db'), HEALTH_FILE: join(dir, 'health.json') }, encoding: 'utf8', timeout: 10_000,
});

it('inspects an active legacy database without migrating it or disrupting the old writer', () => {
  const dir = directory(); const db = openDb(join(dir, 'db'));
  try {
    db.exec(`CREATE TABLE synced (message_id TEXT PRIMARY KEY, group_jid TEXT NOT NULL, immich_asset_id TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE outbox (message_id TEXT PRIMARY KEY, group_jid TEXT NOT NULL, album_name TEXT NOT NULL, file_path TEXT NOT NULL,
      file_name TEXT NOT NULL, mime_type TEXT NOT NULL, captured_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT, created_at INTEGER NOT NULL, next_try_at INTEGER NOT NULL DEFAULT 0);
      INSERT INTO synced VALUES ('done', '111@g.us', 'asset', 'created', 1000)`);
    const oldEnqueue = db.prepare(`INSERT INTO outbox VALUES (?, '111@g.us', 'Old album', '/synthetic', 'p.jpg', 'image/jpeg', 1000, 0, NULL, 1000, 0)
      ON CONFLICT(message_id) DO NOTHING`);
    oldEnqueue.run('before');
    const schema = db.prepare('SELECT sql FROM sqlite_master ORDER BY name').all();
    const output = status(dir);
    expect(output).toContain('Total synced assets: 1'); expect(output).toContain('default'); expect(output).toContain('111@g.us');
    expect(db.prepare('SELECT sql FROM sqlite_master ORDER BY name').all()).toEqual(schema);
    expect(() => oldEnqueue.run('after')).not.toThrow();
    expect(db.prepare('SELECT COUNT(*) AS c FROM outbox').get()).toEqual({ c: 2 });
  } finally { db.close(); }
});

it('reports account counts and cutover on a current database without changing state', () => {
  const dir = directory(); const db = openDb(join(dir, 'db'));
  try {
    const dedup = new DedupStore(db); const outbox = new OutboxStore(db);
    dedup.markDone('done', '111@g.us', 'asset', 'created', 1000, 'alice');
    outbox.enqueue({ targetId: 'bob', messageId: 'pending', groupJid: '222@g.us', albumName: '', filePath: '/synthetic', fileName: 'p.jpg', mimeType: 'image/jpeg', capturedAt: 2000, createdAt: 2000 });
    db.prepare("UPDATE capture_metadata SET value=1000 WHERE key='legacy_zip_cutover'").run();
    const output = status(dir);
    expect(output).toContain('alice'); expect(output).toContain('bob'); expect(output).toContain('1970-01-01T00:00:01.000Z');
    expect(outbox.depth()).toBe(1); expect(dedup.count()).toBe(1);
  } finally { db.close(); }
});

it('reports no captured state without creating a missing database or its directory', () => {
  const dir = join(directory(), 'absent');
  expect(status(dir)).toContain('Total synced assets: 0');
  expect(existsSync(dir)).toBe(false);
});
