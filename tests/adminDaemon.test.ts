import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ startWaClient: vi.fn(), download: vi.fn(), reupload: vi.fn() }));
vi.mock('../src/wa/client.ts', () => ({ startWaClient: mocks.startWaClient }));
vi.mock('../src/wa/mediaReupload.ts', () => ({ requestMediaReupload: mocks.reupload }));
vi.mock('@whiskeysockets/baileys', async (original) => ({
  ...(await original<typeof import('@whiskeysockets/baileys')>()), downloadMediaMessage: mocks.download,
}));
let dir: string; let upstream: Server; let original: Map<string, Function[]>; let exits: ReturnType<typeof vi.spyOn>;
const auth = 'Basic ' + Buffer.from('admin:synthetic-admin-password').toString('base64');
let url: string; let uploadKeys: string[];
beforeEach(async () => {
  original = new Map((['SIGINT', 'SIGTERM'] as const).map((signal) => [signal, process.listeners(signal)]));
  exits = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  dir = mkdtempSync(join(tmpdir(), 'admin-daemon-')); uploadKeys = [];
  upstream = createServer(async (req, res) => {
    for await (const _ of req) { /* consume multipart */ }
    res.setHeader('Content-Type', 'application/json');
    const key = String(req.headers['x-api-key']);
    if (req.url === '/api/users/me') res.end(JSON.stringify({ id: key === 'bob-key' ? 'bob-owner' : 'original-owner' }));
    else if (req.url === '/api/assets') {
      uploadKeys.push(key);
      if (key === 'original-key') { res.writeHead(401); res.end('unavailable'); }
      else res.end(JSON.stringify({ id: 'bob-asset', status: 'created' }));
    } else { res.writeHead(404); res.end('{}'); }
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const reserve = createServer(); await new Promise<void>((r) => reserve.listen(0, '127.0.0.1', r));
  const port = (reserve.address() as AddressInfo).port; await new Promise<void>((r) => reserve.close(() => r()));
  url = `http://127.0.0.1:${port}`;
  writeFileSync(join(dir, 'admin-password'), 'synthetic-admin-password', { mode: 0o600 });
  const env = {
    ADMIN_PASSWORD_FILE: join(dir, 'admin-password'), ADMIN_HOST: '127.0.0.1', ADMIN_PORT: String(port), ADMIN_ORIGIN: '',
    IMMICH_ROUTING_FILE: join(dir, 'managed', 'routing.json'), IMMICH_URL: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    IMMICH_API_KEY: 'original-key', WHITELIST_GROUPS: '111@g.us', ALBUM_MODE: 'none', BACKFILL: 'false', BACKFILL_GROUP_JID: '',
    WA_AUTH_DIR: join(dir, 'auth'), DEDUP_DB: join(dir, 'synced.db'), OUTBOX_DIR: join(dir, 'outbox'), HEALTH_FILE: join(dir, 'health.json'),
    DRAIN_INTERVAL_MS: '20', DRAIN_BASE_BACKOFF_MS: '50', LOG_LEVEL: 'silent',
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  mocks.startWaClient.mockReset().mockResolvedValue(undefined);
  mocks.download.mockReset().mockResolvedValue(Buffer.from('synthetic photo'));
  mocks.reupload.mockReset().mockImplementation(async (_sock, message) => message);
});
async function stop() {
  const before = exits.mock.calls.length;
  const listeners = process.listeners('SIGTERM').filter((l) => !original.get('SIGTERM')!.includes(l));
  for (const listener of listeners) listener('SIGTERM');
  if (listeners.length) await vi.waitFor(() => expect(exits.mock.calls.length).toBeGreaterThan(before));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) for (const listener of process.listeners(signal)) {
    if (!original.get(signal)!.includes(listener)) process.off(signal, listener);
  }
}
afterEach(async () => {
  await stop(); exits.mockRestore(); vi.unstubAllEnvs();
  upstream.closeAllConnections(); await new Promise<void>((r) => upstream.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});
async function state() {
  const res = await fetch(url + '/api/state', { headers: { Authorization: auth } }); expect(res.status).toBe(200); return res.json();
}
async function post(path: string, body: object) {
  const s = await state();
  const res = await fetch(url + path, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json', 'X-Admin-Action': '1', 'If-Match': s.revision }, body: JSON.stringify(body) });
  expect(res.status, await res.text()).toBe(200);
}
async function boot(resolveGroups = true) {
  vi.resetModules(); await import('../src/index.ts');
  await vi.waitFor(async () => expect((await state()).restarting).toBe(false));
  const options = mocks.startWaClient.mock.calls.at(-1)![0];
  const sock = { ev: { flush: vi.fn() }, ws: { isOpen: true, on: vi.fn() }, groupFetchAllParticipating: vi.fn(async () => ({
    a: { id: '111@g.us', subject: 'Original group' }, b: { id: '222@g.us', subject: 'Bob’s group' },
  })) };
  if (resolveGroups) await options.onReady(sock);
  return { options, sock };
}
const photo = (jid: string, id: string) => ({ key: { remoteJid: jid, id }, messageTimestamp: Math.floor(Date.now() / 1000), message: { imageMessage: { mimetype: 'image/jpeg' } } });
it('applies user changes through the real daemon, preserves removed-owner media and resumes the healthy owner after restart', async () => {
  let daemon = await boot();
  expect((await state()).groups).toHaveLength(2);
    daemon.sock.groupFetchAllParticipating.mockResolvedValueOnce({
      c: { id: '333@g.us', subject: 'Newly joined group' },
    } as never);
    await post('/api/refresh-groups', {});
    expect((await state()).groups).toEqual([{ jid: '333@g.us', name: 'Newly joined group' }]);
  await daemon.options.onMessage(daemon.sock, photo('111@g.us', 'ORIGINAL'));
  await vi.waitFor(() => expect(uploadKeys).toContain('original-key'));
  const db = new Database(join(dir, 'synced.db'));
  try {
    const originalRow = db.prepare('SELECT target_id, file_path FROM outbox').get() as { target_id: string; file_path: string };
    expect(originalRow.target_id).toBe('default');
    await post('/api/change', { action: 'addUser', name: 'Bob', apiKey: 'bob-key' });
    const bob = (await state()).users.find((u: { name: string }) => u.name === 'Bob').id;
    await post('/api/change', { action: 'saveRoute', jid: '222@g.us', target: bob, album: '', backfill: false });
    await post('/api/change', { action: 'setEnabled', id: 'default', enabled: false });
    expect((await state()).pendingRestart).toBe(true);
    await post('/api/apply', {});
    await vi.waitFor(() => expect(exits).toHaveBeenCalledWith(0));
    // The container supervisor is simulated by starting the same entry point again.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) for (const listener of process.listeners(signal)) {
      if (!original.get(signal)!.includes(listener)) process.off(signal, listener);
    }
    const before = uploadKeys.length;
    const paused = db.prepare('SELECT attempts, next_try_at, last_error FROM outbox').get();
    daemon = await boot();
    expect((await state()).pendingRestart).toBe(false);
    mocks.download.mockClear(); await daemon.options.onMessage(daemon.sock, photo('111@g.us', 'REMOVED'));
    expect(mocks.download).not.toHaveBeenCalled();
    await daemon.options.onMessage(daemon.sock, photo('222@g.us', 'BOB'));
    await vi.waitFor(() => expect(db.prepare('SELECT COUNT(*) AS n FROM synced WHERE target_id = ?').get(bob)).toEqual({ n: 1 }));
    expect(uploadKeys.slice(before)).toEqual(['bob-key']);
    expect(db.prepare('SELECT target_id FROM outbox').all()).toEqual([{ target_id: 'default' }]);
    expect(existsSync(originalRow.file_path)).toBe(true);
    expect(db.prepare('SELECT attempts, next_try_at, last_error FROM outbox').get()).toEqual(paused);
    expect(mocks.startWaClient).toHaveBeenCalledTimes(2); // One per process, no admin pairing.
  } finally { db.close(); }
});

it.each(['expired media', 'initial group lookup'])('defers Apply after flushing a photo needing %s without revoking its capture prerequisites', async (kind) => {
  const daemon = await boot(kind !== 'initial group lookup');
  let resolveGroups!: (groups: object) => void;
  let ready: Promise<void> | undefined;
  if (kind === 'initial group lookup') {
    daemon.sock.groupFetchAllParticipating.mockImplementationOnce(() => new Promise((resolve) => { resolveGroups = resolve as never; }));
    ready = daemon.options.onReady(daemon.sock);
  }
  let finishRecovery!: () => void;
  if (kind === 'expired media') {
    mocks.reupload.mockImplementationOnce((_sock, message) => new Promise((resolve) => { finishRecovery = () => resolve(message); }));
    mocks.download.mockImplementation(async (message, _type, _options, context) => {
      await context.reuploadRequest(message);
      return Buffer.from('recovered photo');
    });
  }
  let delivery: Promise<void> | undefined;
  daemon.sock.ev.flush.mockImplementationOnce(() => {
    delivery = daemon.options.onMessage(daemon.sock, photo('111@g.us', 'FLUSHED'));
    daemon.options.onDelivery(delivery);
  });
  const s = await state();
  const response = await fetch(url + '/api/apply', { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json', 'X-Admin-Action': '1', 'If-Match': s.revision }, body: '{}' });
  expect(response.status).toBe(409);
  expect(daemon.options.signal.aborted).toBe(false); expect(exits).not.toHaveBeenCalled();
  if (kind === 'expired media') {
    await vi.waitFor(() => expect(finishRecovery).toBeTypeOf('function')); finishRecovery();
  } else {
    resolveGroups({ a: { id: '111@g.us', subject: 'Original group' } }); await ready;
  }
  await delivery;
  await vi.waitFor(() => {
    const db = new Database(join(dir, 'synced.db'), { readonly: true });
    try { expect(db.prepare('SELECT COUNT(*) n FROM outbox WHERE message_id = ?').get('111@g.us:FLUSHED')).toEqual({ n: 1 }); }
    finally { db.close(); }
  });
  await post('/api/apply', {}); await vi.waitFor(() => expect(exits).toHaveBeenCalledWith(0));
});

it('starts an empty installation for first-user setup without a legacy key or whitelist', async () => {
  vi.stubEnv('IMMICH_API_KEY', ''); vi.stubEnv('WHITELIST_GROUPS', '');
  await boot();
  const result = await state();
  expect(result.users).toEqual([]); expect(result.routes).toEqual([]); expect(result.groups).toHaveLength(2);
  expect(mocks.download).not.toHaveBeenCalled(); expect(uploadKeys).toEqual([]);
});

it.each(['success', 'failure'])('refuses Apply during an accepted photo download (%s), then permits a safe restart', async (outcome) => {
  const daemon = await boot();
  const { MediaReuploadTimeoutError } = await import('../src/wa/downloadMedia.ts');
  let finish!: () => void;
  mocks.download.mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => outcome === 'success' ? resolve(Buffer.from('accepted photo')) : reject(new MediaReuploadTimeoutError('synthetic download failure'));
  }));
  const captured = daemon.options.onMessage(daemon.sock, photo('111@g.us', 'IN_FLIGHT'));
  try {
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const s = await state();
    const res = await fetch(url + '/api/apply', { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json', 'X-Admin-Action': '1', 'If-Match': s.revision }, body: '{}' });
    expect(res.status).toBe(409); expect(await res.text()).toContain('still being captured');
    expect(exits).not.toHaveBeenCalled(); expect((await state()).restarting).toBe(false);
    finish(); await captured;
    await post('/api/apply', {});
    await vi.waitFor(() => expect(exits).toHaveBeenCalledWith(0));
    const db = new Database(join(dir, 'synced.db'), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) n FROM outbox WHERE message_id = ?').get('111@g.us:IN_FLIGHT')).toEqual({ n: outcome === 'success' ? 1 : 0 });
    } finally { db.close(); }
  } finally { finish?.(); await captured; }
});
it('cancels a scheduled Apply if a photo starts in its response-to-restart window', async () => {
  const daemon = await boot();
  await post('/api/apply', {});
  let finish!: () => void;
  mocks.download.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(Buffer.from('late photo')); }));
  const captured = daemon.options.onMessage(daemon.sock, photo('111@g.us', 'LATE'));
  try {
    await vi.waitFor(async () => expect((await state()).restartError).toContain('still being captured'));
    expect(exits).not.toHaveBeenCalled(); expect((await state()).restarting).toBe(false);
    finish(); await captured;
    await post('/api/apply', {});
    await vi.waitFor(() => expect(exits).toHaveBeenCalledWith(0));
  } finally { finish?.(); await captured; }
});

it.each(['direct download', 'phone recovery'])('finishes every photo in a late buffered batch needing %s before closing its database', async (kind) => {
  const daemon = await boot();
  const releases: (() => void)[] = [];
  mocks.download.mockImplementation(async (message, _type, _options, context) => {
    if (kind === 'phone recovery') await context.reuploadRequest(message);
    return new Promise((resolve) => { releases.push(() => resolve(Buffer.from('buffered photo'))); });
  });
  daemon.options.signal.addEventListener('abort', () => {
    const task = (async () => {
      await daemon.options.onMessage(daemon.sock, photo('111@g.us', 'BUFFERED_ONE'));
      await daemon.options.onMessage(daemon.sock, photo('111@g.us', 'BUFFERED_TWO'));
    })();
    daemon.options.onDelivery(task);
  }, { once: true });
  await post('/api/apply', {});
  try {
    await vi.waitFor(() => expect(releases).toHaveLength(1)); expect(exits).not.toHaveBeenCalled();
    releases[0]!();
    await vi.waitFor(() => expect(releases).toHaveLength(2)); expect(exits).not.toHaveBeenCalled();
    releases[1]!();
    await vi.waitFor(() => expect(exits).toHaveBeenCalledWith(0));
    expect(mocks.reupload).toHaveBeenCalledTimes(kind === 'phone recovery' ? 2 : 0);
    const db = new Database(join(dir, 'synced.db'), { readonly: true });
    try { expect(db.prepare('SELECT message_id FROM outbox ORDER BY message_id').pluck().all()).toEqual(['111@g.us:BUFFERED_ONE', '111@g.us:BUFFERED_TWO']); }
    finally { db.close(); }
  } finally { for (const release of releases) release(); }
});
