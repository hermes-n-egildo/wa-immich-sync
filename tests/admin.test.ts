import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdminStore } from '../src/admin/store.ts';
import { adminSettings, startAdminServer, type AdminSettings } from '../src/admin/server.ts';
import { loadRoutingConfig } from '../src/routing.ts';
import { loadConfig } from '../src/config.ts';

let dir: string; let immich: Server; let admin: Server; let store: AdminStore; let url: string;
let settings: AdminSettings; let restart: ReturnType<typeof vi.fn<() => void>>;
let requests: string[]; let release: (() => void) | undefined;
const auth = 'Basic ' + Buffer.from('admin:synthetic-password-123').toString('base64');
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'admin-')); requests = []; release = undefined;
  immich = createServer((req, res) => {
    const key = String(req.headers['x-api-key']); requests.push(key);
    const finish = () => {
      res.setHeader('Content-Type', 'application/json');
      if (key === 'bad') { res.writeHead(401); res.end('private upstream echo bad'); }
      else if (key === 'redirect') { res.writeHead(307, { Location: '/unexpected' }); res.end(); }
      else res.end(JSON.stringify({ id: key.startsWith('alice') ? 'alice-owner' : 'bob-owner' }));
    };
    if (key === 'held') release = finish; else finish();
  });
  await new Promise<void>((r) => immich.listen(0, '127.0.0.1', r));
  store = new AdminStore(join(dir, 'routing.json'), `http://127.0.0.1:${(immich.address() as AddressInfo).port}`);
  store.initialize();
  settings = { path: store.path, password: 'synthetic-password-123', host: '127.0.0.1', port: 0 };
  restart = vi.fn();
  admin = await startAdminServer({ store, settings, restart, groups: () => ({ connected: true, groupsReady: true, groups: [{ jid: '111@g.us', name: '<Family & friends>' }] }) });
  settings.port = (admin.address() as AddressInfo).port;
  url = `http://127.0.0.1:${settings.port}`;
  vi.stubEnv('IMMICH_ROUTING_FILE', store.path);
});
afterEach(async () => {
  release?.();
  for (const server of [admin, immich]) {
    server?.closeAllConnections();
    if (server?.listening) await new Promise<void>((r) => server.close(() => r()));
  }
  vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true });
});
async function state() { return (await fetch(url + '/api/state', { headers: { Authorization: auth } })).json(); }
async function change(body: object, revision = store.read().revision) {
  return fetch(url + '/api/change', { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json', 'X-Admin-Action': '1', 'If-Match': revision }, body: JSON.stringify(body) });
}
async function add(name: string, apiKey: string) {
  const response = await change({ action: 'addUser', name, apiKey }); expect(response.status).toBe(200);
  return store.publicState().users.find((u) => u.name === name)!.id;
}
it('adds two owners and group destinations through authenticated HTTP without exposing credentials', async () => {
  const alice = await add('Alice', 'alice-one'); const bob = await add('Bob', 'bob-one');
  expect((await change({ action: 'saveRoute', jid: '111@g.us', target: alice, album: 'Family', backfill: false })).status).toBe(200);
  expect((await change({ action: 'saveRoute', jid: '222@g.us', target: bob, album: '', backfill: true })).status).toBe(200);
  const routing = loadRoutingConfig()!;
  expect([...routing.targets]).toEqual([[alice, 'alice-one'], [bob, 'bob-one']]);
  expect(routing.routes.get('222@g.us')).toEqual({ target: bob, album: '', backfill: true });
  const output = JSON.stringify(await state());
  expect(output).toContain('Alice'); expect(output).toContain('<Family & friends>');
  for (const secret of ['alice-one', 'bob-one', 'apiKeyFile', 'ownerId', 'synthetic-password-123']) expect(output).not.toContain(secret);
  for (const path of readdirSync(dir)) expect(statSync(join(dir, path)).mode & 0o077).toBe(0);
  expect((await state()).pendingRestart).toBe(true);
});
it('rejects invalid and redirected keys without modifying settings or writing key files', async () => {
  const before = readFileSync(store.path, 'utf8'); const files = readdirSync(dir);
  for (const apiKey of ['bad', 'redirect']) {
    const response = await change({ action: 'addUser', name: 'Rejected', apiKey });
    expect(response.status).toBe(400); expect(await response.text()).not.toContain('private upstream echo');
  }
  expect(readFileSync(store.path, 'utf8')).toBe(before); expect(readdirSync(dir)).toEqual(files);
  expect(requests).toEqual(['bad', 'redirect']);
});
it('retains stable identities and group reservations on removal, supports empty active routes and restore', async () => {
  const id = await add('Alice', 'alice-one');
  await change({ action: 'saveRoute', jid: '111@g.us', target: id, backfill: false });
  const keyPath = store.read().document.targets[id]!.apiKeyFile;
  await change({ action: 'setEnabled', id, enabled: false });
  expect(loadRoutingConfig()!.targets.get(id)).toBeUndefined();
  expect([...loadRoutingConfig()!.routes]).toEqual([]);
  expect(loadConfig([]).whitelist).toEqual([]);
  expect(store.read().document.routes['111@g.us']!.target).toBe(id);
  expect(existsSync(join(dir, keyPath))).toBe(true);
  expect((await change({ action: 'addUser', name: 'Reused owner', apiKey: 'alice-two' })).status).toBe(400);
  await change({ action: 'setEnabled', id, enabled: true });
  expect(loadRoutingConfig()!.routes.get('111@g.us')!.target).toBe(id);
});
it('rotates only within the same verified owner, with stale save protection', async () => {
  const id = await add('Alice', 'alice-one'); const revision = store.read().revision;
  expect((await change({ action: 'rotateKey', id, apiKey: 'bob-one' })).status).toBe(400);
  expect(loadRoutingConfig()!.targets.get(id)).toBe('alice-one');
  expect((await change({ action: 'rotateKey', id, apiKey: 'alice-two' })).status).toBe(200);
  expect(loadRoutingConfig()!.targets.get(id)).toBe('alice-two');
  expect((await change({ action: 'setEnabled', id, enabled: false }, revision)).status).toBe(409);
  expect(loadRoutingConfig()!.targets.get(id)).toBe('alice-two');
});
it('requires explicit confirmation before assigning an existing group to another owner', async () => {
  const alice = await add('Alice', 'alice-one'); const bob = await add('Bob', 'bob-one');
  await change({ action: 'saveRoute', jid: '111@g.us', target: alice, backfill: false });
  const next = { action: 'saveRoute', jid: '111@g.us', target: bob, backfill: false };
  expect((await change(next)).status).toBe(409);
  expect(loadRoutingConfig()!.routes.get('111@g.us')!.target).toBe(alice);
  expect((await change({ ...next, confirmReassign: true })).status).toBe(200);
  expect(loadRoutingConfig()!.routes.get('111@g.us')!.target).toBe(bob);
});
it('protects every resource and refuses cross-origin, unversioned and non-JSON changes', async () => {
  expect((await fetch(url + '/')).status).toBe(401);
  expect((await fetch(url + '/api/state')).status).toBe(401);
  expect((await fetch(url + '/api/state', { headers: { Authorization: auth, Origin: 'https://other.example' } })).status).toBe(403);
  expect((await fetch(url + '/api/change', { method: 'POST', headers: { Authorization: auth }, body: '{}' })).status).toBe(403);
  expect((await fetch(url + '/api/change', { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json', 'X-Admin-Action': '1' }, body: '{}' })).status).toBe(409);
  expect((await change({ action: 'setEnabled', id: 'constructor', enabled: true })).status).toBe(404);
  expect(store.publicState().users).toEqual([]);
  const page = await fetch(url + '/', { headers: { Authorization: auth } });
  expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect(page.headers.get('cache-control')).toBe('no-store');
  expect(await page.text()).toContain('Add user');
  expect((await fetch(url + '/app.js', { headers: { Authorization: auth } })).status).toBe(200);
});
it('does not restart during an outstanding key check, and restarts only after explicit apply', async () => {
  const pending = change({ action: 'addUser', name: 'Held', apiKey: 'held' });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  const apply = () => fetch(url + '/api/apply', { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json', 'X-Admin-Action': '1', 'If-Match': store.read().revision }, body: '{}' });
  expect((await apply()).status).toBe(409); expect(restart).not.toHaveBeenCalled();
  release!(); release = undefined; expect((await pending).status).toBe(200);
  expect(restart).not.toHaveBeenCalled(); expect((await apply()).status).toBe(200);
  await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
  expect((await change({ action: 'addUser', name: 'After apply', apiKey: 'alice-one' })).status).toBe(409);
});
it('rejects a write that became stale during the remote key check', async () => {
  const pending = change({ action: 'addUser', name: 'Held', apiKey: 'held' });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  await add('Alice', 'alice-one'); release!(); release = undefined;
  expect((await pending).status).toBe(409);
  expect(store.publicState().users.map((u) => u.name)).toEqual(['Alice']);
  expect(readdirSync(dir).filter((f) => f.startsWith('key-'))).toHaveLength(1);
});
it('bootstraps exact-JID legacy configuration once and refuses ambiguous group names', () => {
  const imported = new AdminStore(join(dir, 'imported', 'routing.json'), 'http://unused.test');
  imported.initialize({ apiKey: 'original-private-key', groups: ['111@g.us'], album: 'Family' });
  const snapshot = imported.read();
  expect(snapshot.document.routes).toEqual({ '111@g.us': { target: 'default', album: 'Family' } });
  imported.initialize({ apiKey: 'replacement-never-used', groups: ['333@g.us'] });
  expect(imported.read().revision).toBe(snapshot.revision);
  const invalid = new AdminStore(join(dir, 'invalid', 'routing.json'), 'http://unused.test');
  expect(() => invalid.initialize({ apiKey: 'secret', groups: ['Name collision'] })).toThrow('exact group JIDs');
  expect(readdirSync(join(dir, 'invalid'))).toEqual([]);
  expect(() => invalid.initialize({ apiKey: 'secret', groups: ['111@g.us'], backfillGroup: '222@g.us' })).toThrow('explicit routing file');
  expect(readdirSync(join(dir, 'invalid'))).toEqual([]);
});
it('keeps admin opt-in and validates private credentials, addresses and storage separation', () => {
  vi.stubEnv('ADMIN_PASSWORD_FILE', ''); expect(adminSettings()).toBeUndefined();
  const passwordFile = join(dir, 'password'); writeFileSync(passwordFile, 'synthetic-password-123', { mode: 0o600 });
  vi.stubEnv('ADMIN_PASSWORD_FILE', passwordFile); vi.stubEnv('IMMICH_ROUTING_FILE', join(dir, 'managed', 'routing.json'));
  vi.stubEnv('OUTBOX_DIR', join(dir, 'outbox')); vi.stubEnv('WA_AUTH_DIR', join(dir, 'auth'));
  vi.stubEnv('DEDUP_DB', join(dir, 'media.db')); vi.stubEnv('HEALTH_FILE', join(dir, 'health.json'));
  expect(adminSettings()!.host).toBe('127.0.0.1');
  chmodSync(passwordFile, 0o644); expect(() => adminSettings()).toThrow(); chmodSync(passwordFile, 0o600);
  vi.stubEnv('IMMICH_ROUTING_FILE', join(dir, 'outbox', 'routing.json')); expect(() => adminSettings()).toThrow('overlap');
});

it('keeps malformed private configuration out of actual daemon startup logs', () => {
  const marker = 'synthetic-private-config-never-log';
  mkdirSync(join(dir, 'managed'), { mode: 0o700 });
  const config = join(dir, 'managed', 'routing.json');
  writeFileSync(config, '{"' + marker, { mode: 0o600 });
  writeFileSync(join(dir, 'password'), 'synthetic-password-123', { mode: 0o600 });
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    encoding: 'utf8', timeout: 10_000, env: { ...process.env,
      ADMIN_PASSWORD_FILE: join(dir, 'password'), IMMICH_ROUTING_FILE: config,
      OUTBOX_DIR: join(dir, 'outbox'), WA_AUTH_DIR: join(dir, 'auth'), DEDUP_DB: join(dir, 'db'), HEALTH_FILE: join(dir, 'health'),
      IMMICH_URL: 'http://127.0.0.1:9', LOG_LEVEL: 'info' },
  });
  expect(result.status).toBe(1);
  expect(result.stdout + result.stderr).toContain('Cannot read private routing settings');
  expect(result.stdout + result.stderr).not.toContain(marker);
});
it('reports read-only storage separately from an actual competing writer through HTTP', async () => {
  await add('Alice', 'alice-one');
  chmodSync(dir, 0o500);
  try {
    const res = await change({ action: 'setEnabled', id: store.publicState().users[0]!.id, enabled: false });
    expect(res.status).toBe(503); expect(await res.text()).toContain('storage is not writable');
  } finally { chmodSync(dir, 0o700); }
  writeFileSync(store.path + '.lock', '', { mode: 0o600 });
  const res = await change({ action: 'setEnabled', id: store.publicState().users[0]!.id, enabled: false });
  expect(res.status).toBe(409); expect(await res.text()).toContain('Another settings write');
  rmSync(store.path + '.lock');
  expect(store.publicState().users[0]!.enabled).toBe(true);
});
it('verifies imported owners before adding users, retaining the original identity and routes', async () => {
  rmSync(store.path); store.initialize({ apiKey: 'alice-one', groups: ['111@g.us'] });
  const before = readFileSync(store.path, 'utf8'); const files = readdirSync(dir);
  expect((await change({ action: 'addUser', name: 'Duplicate Alice', apiKey: 'alice-two' })).status).toBe(400);
  expect(readFileSync(store.path, 'utf8')).toBe(before); expect(readdirSync(dir)).toEqual(files);
  await add('Bob', 'bob-one');
  expect(store.read().document.targets.default!.ownerId).toBe('alice-owner');
  expect(store.read().document.routes['111@g.us']!.target).toBe('default');
});
it('isolates an unverifiable removed import while allowing unrelated users and safe recovery', async () => {
  rmSync(store.path); store.initialize({ apiKey: 'bad', groups: ['111@g.us'] });
  const before = readFileSync(store.path, 'utf8');
  const res = await change({ action: 'addUser', name: 'Bob', apiKey: 'bob-one' });
  expect(res.status).toBe(400); expect(await res.text()).toContain('existing user');
  expect(readFileSync(store.path, 'utf8')).toBe(before);
  expect((await change({ action: 'setEnabled', id: 'default', enabled: false })).status).toBe(200);
  await add('Bob', 'bob-one');
  const restore = await change({ action: 'setEnabled', id: 'default', enabled: true });
  expect(restore.status).toBe(400); expect(await restore.text()).toContain('Cannot restore');
  expect(store.read().document.targets.default!.disabled).toBe(true);
  expect(store.read().document.routes['111@g.us']!.target).toBe('default');
});
