import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadRoutingConfig } from '../src/routing.ts';
import { loadConfig, loadImmichEnv, outboxGuards } from '../src/config.ts';
import { assertNoOverlap } from '../src/sync/staging.ts';

let dir: string;
const settings = () => ({ version: 1, targets: { alice: { apiKeyFile: 'alice.key' }, bob: { apiKeyFile: 'bob.key' } },
  routes: { '111@g.us': { target: 'alice', album: 'Family' }, '222@g.us': { target: 'bob', backfill: true } } });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'routing-'));
  for (const id of ['alice', 'bob']) writeFileSync(join(dir, `${id}.key`), `${id}-synthetic-key\n`, { mode: 0o600 });
  vi.stubEnv('IMMICH_ROUTING_FILE', join(dir, 'routing.json'));
  vi.stubEnv('IMMICH_URL', 'https://photos.example.test');
  vi.stubEnv('IMMICH_API_KEY', '');
  vi.stubEnv('WHITELIST_GROUPS', '');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
function save(value: unknown = settings()) { writeFileSync(join(dir, 'routing.json'), JSON.stringify(value)); }
it('loads private key files relative to the config and uses exact routes without legacy credentials', () => {
  save();
  const routing = loadRoutingConfig()!;
  expect([...routing.targets]).toEqual([['alice', 'alice-synthetic-key'], ['bob', 'bob-synthetic-key']]);
  expect(loadConfig([...routing.routes.keys()]).whitelist).toEqual(['111@g.us', '222@g.us']);
  expect(loadImmichEnv(false).immichUrl).toBe('https://photos.example.test');
  expect(() => assertNoOverlap(dir, outboxGuards(routing.files))).toThrow('overlaps');
});
it('keeps routing opt-in', () => { vi.stubEnv('IMMICH_ROUTING_FILE', ''); expect(loadRoutingConfig()).toBeUndefined(); });
it.each(['name', '111@g.us.backup', '123@s.whatsapp.net'])('rejects non-exact group %s', (name) => {
  save({ ...settings(), routes: { [name]: { target: 'alice' } } });
  expect(() => loadRoutingConfig()).toThrow('Invalid IMMICH_ROUTING_FILE');
});
it('rejects unknown targets before attempting to read credentials', () => {
  const value = settings(); value.routes['111@g.us'].target = 'unknown'; value.targets.alice.apiKeyFile = '/missing'; save(value);
  expect(() => loadRoutingConfig()).toThrow('Invalid IMMICH_ROUTING_FILE');
});
it.each(['{"version":1,"version":1,"targets":{},"routes":{}}',
  '{"version":1,"targets":{"alice":{"apiKeyFile":"alice.key","apiKeyFile":"bob.key"}},"routes":{"111@g.us":{"target":"alice"}}}',
  '{"version":1,"targets":{"alice":{"apiKeyFile":"alice.key"}},"routes":{"111@g.us":{"target":"alice"},"111@g.us":{"target":"alice"}}}'])('rejects duplicate JSON properties', (text) => {
  writeFileSync(join(dir, 'routing.json'), text); expect(() => loadRoutingConfig()).toThrow('Invalid');
});
it.each([0o644, 0o640])('rejects exposed secrets (%s)', (mode) => {
  save(); chmodSync(join(dir, 'alice.key'), mode);
  expect(loadRoutingConfig()!.targets.get('alice')).toBeUndefined();
  expect(loadRoutingConfig()!.targets.get('bob')).toBe('bob-synthetic-key');
});
it('never prints config contents or key values on invalid input', () => {
  save({ ...settings(), secret: 'DO-NOT-PRINT' });
  try { loadRoutingConfig(); throw new Error('must reject'); } catch (err) {
    expect(String(err)).toContain('Invalid IMMICH_ROUTING_FILE'); expect(String(err)).not.toContain('DO-NOT-PRINT');
  }
});
it('rejects missing, empty and oversized files and invalid references', () => {
  expect(() => loadRoutingConfig()).toThrow();
  save(); writeFileSync(join(dir, 'alice.key'), ''); expect(loadRoutingConfig()!.targets.get('alice')).toBeUndefined();
  writeFileSync(join(dir, 'alice.key'), 'a'.repeat(4097)); expect(loadRoutingConfig()!.targets.get('alice')).toBeUndefined();
  writeFileSync(join(dir, 'routing.json'), ' '.repeat(1_048_577)); expect(() => loadRoutingConfig()).toThrow();
});


it('keeps healthy accounts configured when another key is unavailable', () => {
  save(); rmSync(join(dir, 'alice.key'));
  const routing = loadRoutingConfig()!;
  expect(routing.targets.has('alice')).toBe(true);
  expect(routing.targets.get('alice')).toBeUndefined();
  expect(routing.targets.get('bob')).toBe('bob-synthetic-key');
});
