import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDb } from '../src/sync/db.ts';

let dir: string; let env: NodeJS.ProcessEnv;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'routed-import-')); mkdirSync(join(dir, 'export'));
  writeFileSync(join(dir, 'export', 'IMG-20240101-WA0001.jpg'), 'synthetic-media');
  for (const id of ['alice', 'bob']) writeFileSync(join(dir, id), `${id}-key`, { mode: 0o600 });
  writeFileSync(join(dir, 'routing.json'), JSON.stringify({ version: 1, targets: { alice: { apiKeyFile: 'alice' }, bob: { apiKeyFile: 'bob' } },
    routes: { '111@g.us': { target: 'alice' }, '222@g.us': { target: 'bob' } } }));
  env = { ...process.env, IMMICH_ROUTING_FILE: join(dir, 'routing.json'), IMMICH_API_KEY: '', WHITELIST_GROUPS: '',
    DEDUP_DB: join(dir, 'db.sqlite'), OUTBOX_DIR: join(dir, 'outbox'), WA_AUTH_DIR: join(dir, 'auth'), HEALTH_FILE: join(dir, 'health.json'), LOG_LEVEL: 'silent' };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const command = () => [resolve('node_modules/tsx/dist/cli.mjs'), 'scripts/import-export.ts', join(dir, 'export')];
it('requires a configured target before creating a database or staging files', () => {
  for (const args of [[], ['--target', 'missing']]) {
    const result = spawnSync(process.execPath, [...command(), ...args], { env, encoding: 'utf8', timeout: 10_000 });
    expect(result.status).toBe(1); expect(existsSync(env.DEDUP_DB!)).toBe(false); expect(existsSync(env.OUTBOX_DIR!)).toBe(false);
  }
});
it('persists the explicit import target and allows the same bytes for another owner', () => {
  for (const id of ['alice', 'bob']) execFileSync(process.execPath, [...command(), '--target', id, '--album', 'Old Photos'], { env, timeout: 10_000 });
  const db = openDb(env.DEDUP_DB!);
  try {
    expect(db.prepare("SELECT value FROM capture_metadata WHERE key='routed_policy'").get()).toEqual({ value: 1 });
    expect(db.prepare('SELECT target_id, album_name FROM outbox ORDER BY target_id').all()).toEqual([
    { target_id: 'alice', album_name: 'Old Photos' }, { target_id: 'bob', album_name: 'Old Photos' },
  ]); } finally { db.close(); }
});


it.each([
  ['none', '', [], ''],
  ['single', 'Personal', [], 'Personal'],
  ['per-group', '', [], 'WhatsApp Import'],
  ['none', '', ['--album', 'Explicit'], 'Explicit'],
  ['single', 'Personal', ['--album', ''], ''],
])('honors routed CLI album mode %s and explicit override', (mode, single, flags, album) => {
  execFileSync(process.execPath, [...command(), '--target', 'bob', ...flags], {
    env: { ...env, ALBUM_MODE: mode, SINGLE_ALBUM_NAME: single }, timeout: 10_000,
  });
  const db = openDb(env.DEDUP_DB!);
  try { expect(db.prepare('SELECT album_name FROM outbox').get()).toEqual({ album_name: album }); } finally { db.close(); }
});
