import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { WAMessage } from '@whiskeysockets/baileys';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openDb } from '../src/sync/db.ts';
import { DedupStore } from '../src/sync/dedupStore.ts';
import { OutboxStore } from '../src/sync/outboxStore.ts';
import { createIngest } from '../src/sync/ingest.ts';
import { importFolder } from '../src/sync/importFolder.ts';
import { startDrain } from '../src/sync/drain.ts';
import { loadRoutingConfig } from '../src/routing.ts';
import { TargetRegistry } from '../src/immich/targetRegistry.ts';
import { ReactionStore, createReactor } from '../src/sync/reactions.ts';
import type { RoutingConfig } from '../src/routing.ts';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let dir: string; let server: Server; let url: string;
let failAlice: boolean; let heldAlice: (() => void) | undefined;
let seen: { key: string; path: string; body: string }[];
let databases: Database.Database[];
let visibleAlbums: unknown[]; let denyIdentity: boolean;
let deletedAlbumKey: string | undefined;
let missingAlbumStatus: number;
const routing = (): RoutingConfig => ({ files: [], targets: new Map([['alice', 'alice-key'], ['bob', 'bob-key']]),
  routes: new Map([['111@g.us', { target: 'alice', album: 'Family' }], ['222@g.us', { target: 'bob', album: 'Family' }]]) });
const config = { whitelist: ['111@g.us', '222@g.us'], mediaTypes: ['image' as const], backfill: false, albumMode: 'per-group' as const };
beforeEach(async () => {
  visibleAlbums = []; denyIdentity = false; deletedAlbumKey = undefined; missingAlbumStatus = 404;
  dir = mkdtempSync(join(tmpdir(), 'account-routing-')); databases = []; seen = []; failAlice = false; heldAlice = undefined;
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const key = String(req.headers['x-api-key']); const path = req.url!; const body = Buffer.concat(chunks).toString();
    seen.push({ key, path, body }); res.setHeader('content-type', 'application/json');
    if (key === 'alice-key' && failAlice) { res.statusCode = 401; res.end('private upstream echo alice-key'); return; }
    const finish = () => {
      if (path === '/api/users/me') { res.statusCode = denyIdentity ? 403 : 200; res.end(JSON.stringify({ id: `${key}-user` })); }
      else if (path === '/api/assets') res.end(JSON.stringify({ id: `${key}-asset`, status: 'created' }));
      else if (path === '/api/albums' && req.method === 'GET') res.end(JSON.stringify(visibleAlbums));
      else if (path === '/api/albums') res.end(JSON.stringify({ id: `${key}-album` }));
      else if (path === `/api/albums/${key}-album/assets` && deletedAlbumKey === key) { res.statusCode = missingAlbumStatus; res.end(JSON.stringify({ message: 'Album not found' })); }
      else if (path === `/api/albums/${key}-album/assets` || path === `/api/albums/${key}-replacement/assets`) res.end(JSON.stringify([{ id: `${key}-asset`, success: true }]));
      else { res.statusCode = 403; res.end('wrong account album'); }
    };
    if (key === 'alice-key' && body.includes('HOLD-ALICE')) heldAlice = finish;
    else finish();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  heldAlice?.(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const db of databases) if (db.open) db.close(); rmSync(dir, { recursive: true, force: true });
});
function stores() {
  const db = openDb(join(dir, 'state.db')); databases.push(db);
  const dedup = new DedupStore(db); const outbox = new OutboxStore(db); return { db, dedup, outbox };
}
function ingress(state: ReturnType<typeof stores>, route = routing()) {
  const extract = vi.fn(async (_sock: unknown, m: WAMessage) => ({ messageId: `${m.key.remoteJid}:${m.key.id}`, rawMessageId: m.key.id!,
    groupJid: m.key.remoteJid!, groupName: 'Family', kind: 'image' as const, mimeType: 'image/jpeg', fileName: 'p.jpg', timestamp: new Date(1000),
    buffer: Buffer.from(m.key.id!) }));
  const ingest = createIngest({ ...state, routes: route.routes, config, outboxDir: join(dir, 'media'), logger, extract });
  ingest.setGroups(['111@g.us', '222@g.us', '333@g.us'].map((jid) => ({ jid, name: 'Family' })));
  return { ingest, extract };
}
const message = (jid: string, id: string) => ({ key: { remoteJid: jid, id } }) as WAMessage;
const sock = {} as Parameters<ReturnType<typeof createIngest>['ingest']>[0];
function drain(state: ReturnType<typeof stores>, route = routing(), now = Date.now) {
  const registry = new TargetRegistry(url, route);
  return startDrain({ outbox: state.outbox, getImmich: (id) => registry.get(id), logger, batchSize: 10,
    baseBackoffMs: 10, maxBackoffMs: 100, autoStart: false, now });
}
it('persists both destinations across restart and uses separate headers and album caches on the same server', async () => {
  let state = stores(); const { ingest, extract } = ingress(state);
  expect(await ingest.ingest(sock, message('333@g.us', 'NO-DOWNLOAD'))).toBe('skipped-not-whitelisted');
  expect(extract).not.toHaveBeenCalled();
  await ingest.ingest(sock, message('111@g.us', 'ALICE')); await ingest.ingest(sock, message('222@g.us', 'BOB'));
  const paths = state.outbox.allFilePaths(); state.db.close(); state = stores();
  // Current routes no longer include Alice's original group. Queued work still uses Alice.
  const changed = routing(); (changed.routes as Map<string, { target: string }>).set('111@g.us', { target: 'bob' });
  expect(await drain(state, changed).tickAt(10_000)).toEqual({ uploaded: 2, deferred: 0, dropped: 0 });
  expect(seen.filter((r) => r.path === '/api/assets').map((r) => [r.key, r.body.includes('ALICE'), r.body.includes('BOB')]).sort())
    .toEqual([['alice-key', true, false], ['bob-key', false, true]]);
  expect(seen.filter((r) => r.path === '/api/albums' && r.body).map((r) => r.key).sort()).toEqual(['alice-key', 'bob-key']);
  expect(state.dedup.countByTarget()).toEqual([{ target_id: 'alice', c: 1 }, { target_id: 'bob', c: 1 }]);
  expect(paths.every((p) => !existsSync(p))).toBe(true);
});
it('keeps failed-account media and retries it without preventing another account from completing', async () => {
  failAlice = true; const state = stores(); const { ingest } = ingress(state);
  await ingest.ingest(sock, message('111@g.us', 'ALICE')); await ingest.ingest(sock, message('222@g.us', 'BOB'));
  let clock = 10_000;
  const [alicePath] = state.outbox.allFilePaths(); const worker = drain(state, routing(), () => clock);
  expect(await worker.tickAt(10_000)).toEqual({ uploaded: 1, deferred: 1, dropped: 0 });
  expect(state.outbox.has('111@g.us:ALICE', 'alice')).toBe(true); expect(existsSync(alicePath!)).toBe(true);
  expect(state.dedup.has('222@g.us:BOB', 'bob')).toBe(true);
  expect(state.outbox.snapshot().lastError).not.toContain('alice-key');
  expect(state.outbox.snapshot().lastError).toBe('Immich upload failed (HTTP 401); queued for retry');
  failAlice = false; clock = 20_000; expect((await worker.tick()).uploaded).toBe(1); expect(state.outbox.depth()).toBe(0);
});
it('allows a healthy account to finish while another request is still pending', async () => {
  const state = stores(); const { ingest } = ingress(state);
  await ingest.ingest(sock, message('111@g.us', 'HOLD-ALICE')); await ingest.ingest(sock, message('222@g.us', 'BOB'));
  const tick = drain(state).tickAt(10_000);
  await vi.waitFor(() => expect(state.dedup.has('222@g.us:BOB', 'bob')).toBe(true));
  expect(state.outbox.has('111@g.us:HOLD-ALICE', 'alice')).toBe(true);
  expect(heldAlice).toBeTypeOf('function'); heldAlice!(); heldAlice = undefined;
  expect((await tick).uploaded).toBe(2);
});
it('never falls back to another configured credential for a removed target', async () => {
  const state = stores(); const { ingest } = ingress(state);
  await ingest.ingest(sock, message('111@g.us', 'ALICE'));
  const changed = routing(); (changed.targets as Map<string, string>).delete('alice');
  expect((await drain(state, changed).tickAt(10_000)).deferred).toBe(1);
  expect(seen).toHaveLength(0); expect(existsSync(state.outbox.allFilePaths()[0]!)).toBe(true);
});
it('deduplicates an import per account while keeping staged files and reaction stages isolated', async () => {
  const state = stores(); const folder = join(dir, 'export.jpg'); writeFileSync(folder, 'same bytes');
  // A directory containing only media; imported twice under distinct account identities.
  const media = join(dir, 'export'); const { mkdirSync, copyFileSync } = await import('node:fs'); mkdirSync(media); copyFileSync(folder, join(media, 'p.jpg'));
  for (const targetId of ['alice', 'bob']) expect((await importFolder(media, { ...state, targetId, outboxDir: join(dir, 'media'), albumName: 'Family', logger })).queued).toBe(1);
  expect(new Set(state.outbox.allFilePaths()).size).toBe(2);
  const react = new ReactionStore(state.db, { captured: 'wait', stored: 'done' });
  state.dedup.markDone('111@g.us:SAME', '111@g.us', 'alice-old', 'created', 1, 'alice');
  react.add('111@g.us:SAME', { remoteJid: '111@g.us', id: 'SAME' }, 10, 'bob');
  expect(react.showsStored('111@g.us:SAME')).toBe(false);
  state.dedup.markDone('111@g.us:SAME', '111@g.us', 'bob-new', 'created', 1, 'bob');
  expect(react.showsStored('111@g.us:SAME')).toBe(true);
  expect((await drain(state).tickAt(10_000)).uploaded).toBe(2);
  expect((await importFolder(media, { ...state, targetId: 'alice', outboxDir: join(dir, 'media'), albumName: 'Family', logger })).skippedSynced).toBe(1);
});

it('retains routed work when restarting in legacy mode instead of using the legacy owner', async () => {
  const state = stores(); const { ingest } = ingress(state); await ingest.ingest(sock, message('111@g.us', 'ALICE'));
  const uploadBlob = vi.fn();
  const worker = startDrain({ outbox: state.outbox, immich: { uploadBlob, ensureAlbum: vi.fn(), addToAlbum: vi.fn() },
    logger, batchSize: 10, baseBackoffMs: 10, maxBackoffMs: 100, autoStart: false });
  expect((await worker.tickAt(10_000)).deferred).toBe(1); expect(uploadBlob).not.toHaveBeenCalled();
  expect(state.outbox.depth()).toBe(1);
});

it('rewrites a retried captured reaction after the routed stored queue row has been cleaned up', () => {
  const state = stores(); const store = new ReactionStore(state.db, { captured: 'wait', stored: 'done' });
  state.dedup.markDone('111@g.us:R', '111@g.us', 'bob-asset', 'created', 1, 'bob');
  const reactor = createReactor({ store, logger, targetForGroup: () => 'bob' });
  try {
    reactor.connect({ ws: { isOpen: true, on: vi.fn(), off: vi.fn() }, relayMessage: vi.fn() } as never, ['111@g.us']);
    const retried = { reactionMessage: { key: { remoteJid: '111@g.us', id: 'R' }, text: 'wait' } };
    expect(reactor.updateOutgoing(retried).reactionMessage?.text).toBe('done');
    state.db.prepare('DELETE FROM synced').run();
    state.dedup.markDone('111@g.us:R', '111@g.us', 'alice-asset', 'created', 1, 'alice');
    expect(reactor.updateOutgoing(retried).reactionMessage?.text).toBe('');
  } finally { reactor.stop(); }
});


it.each(['queued', 'synced'])('does not replay a previously %s live message into a new account after restart', async (stage) => {
  let state = stores();
  await ingress(state).ingest.ingest(sock, message('111@g.us', 'OLD'));
  if (stage === 'synced') expect((await drain(state).tickAt(10_000)).uploaded).toBe(1);
  state.db.close(); state = stores();
  const changed = routing();
  (changed.routes as Map<string, { target: string }>).set('111@g.us', { target: 'bob' });
  const restarted = ingress(state, changed);
  expect(await restarted.ingest.ingest(sock, message('111@g.us', 'OLD'))).toBe('skipped-dedup');
  expect(restarted.extract).not.toHaveBeenCalled();
  expect(await restarted.ingest.ingest(sock, message('111@g.us', 'NEW'))).toBe('queued');
  await drain(state, changed).tickAt(20_000);
  expect(seen.filter((r) => r.path === '/api/assets' && r.body.includes('OLD')).map((r) => r.key)).toEqual(['alice-key']);
  expect(seen.filter((r) => r.path === '/api/assets' && r.body.includes('NEW')).map((r) => r.key)).toEqual(['bob-key']);
});


it.each(['v2', 'v4'])('files into the authenticated owner’s album when another owner shares the same name (%s)', async (version) => {
  visibleAlbums = [
    { id: 'bob-key-album', albumName: 'Family', ownerId: 'bob-key-user' },
    { id: 'alice-key-album', albumName: 'Family', ...(version === 'v2' ? { ownerId: 'alice-key-user' }
      : { albumUsers: [{ role: 'owner', user: { id: 'alice-key-user' } }] }) },
  ];
  const state = stores(); await ingress(state).ingest.ingest(sock, message('111@g.us', 'ALICE'));
  expect((await drain(state).tickAt(10_000)).uploaded).toBe(1);
  expect(seen.filter((r) => r.path.endsWith('/assets') && r.path !== '/api/assets').map((r) => [r.key, r.path]))
    .toEqual([['alice-key', '/api/albums/alice-key-album/assets']]);
});

it('retains media and sends no album writes when the routed key lacks ownership permission', async () => {
  denyIdentity = true;
  const state = stores(); await ingress(state).ingest.ingest(sock, message('111@g.us', 'ALICE'));
  let clock = 10_000; const worker = drain(state, routing(), () => clock);
  expect((await worker.tickAt(10_000)).deferred).toBe(1);
  expect(seen.some((r) => r.path.startsWith('/api/albums'))).toBe(false);
  expect(state.outbox.depth()).toBe(1); expect(existsSync(state.outbox.allFilePaths()[0]!)).toBe(true);
  denyIdentity = false; clock = 20_000;
  expect((await worker.tick()).uploaded).toBe(1);
  expect(state.outbox.depth()).toBe(0);
});

it.each([400, 404, 410])('retries a deleted album after HTTP%s using its owned replacement', async (status) => {
  const state = stores(); const { ingest } = ingress(state);
  let clock = 10_000; const worker = drain(state, routing(), () => clock);
  await ingest.ingest(sock, message('111@g.us', 'BEFORE-DELETE'));
  expect((await worker.tick()).uploaded).toBe(1);
  deletedAlbumKey = 'alice-key'; missingAlbumStatus = status;
  visibleAlbums = [{ id: 'bob-key-album', albumName: 'Family', ownerId: 'bob-key-user' },
    { id: 'alice-key-replacement', albumName: 'Family', ownerId: 'alice-key-user' }];
  await ingest.ingest(sock, message('111@g.us', 'AFTER-DELETE')); clock = 20_000;
  expect((await worker.tick()).deferred).toBe(1);
  expect(state.outbox.depth()).toBe(1); expect(existsSync(state.outbox.allFilePaths()[0]!)).toBe(true);
  clock = 30_000; expect((await worker.tick()).uploaded).toBe(1); expect(state.outbox.depth()).toBe(0);
  expect(seen.filter((r) => r.path.endsWith('/assets') && r.path !== '/api/assets').map((r) => r.path)).toEqual([
    '/api/albums/alice-key-album/assets', '/api/albums/alice-key-album/assets', '/api/albums/alice-key-replacement/assets',
  ]);
});


it('keeps a dropped live capture bound to its original owner and album across restart', async () => {
  let state = stores(); await ingress(state).ingest.ingest(sock, message('111@g.us', 'DROPPED'));
  rmSync(state.outbox.allFilePaths()[0]!);
  for (let i = 0; i < 3; i++) state.outbox.defer('111@g.us:DROPPED', 'missing', 0, 'alice');
  expect((await drain(state).tickAt(10_000)).dropped).toBe(1);
  state.db.close(); state = stores();
  const changed = routing(); (changed.routes as Map<string, { target: string }>).set('111@g.us', { target: 'bob' });
  const replay = ingress(state, changed);
  expect(await replay.ingest.ingest(sock, message('111@g.us', 'DROPPED'))).toBe('skipped-dedup');
  expect(replay.extract).not.toHaveBeenCalled();
  expect(state.outbox.depth()).toBe(0);
  // Restoring the original owner's route permits recovery, retaining its original album.
  const restored = routing(); (restored.routes as Map<string, { target: string; album?: string }>).set('111@g.us', { target: 'alice', album: 'Changed' });
  expect(await ingress(state, restored).ingest.ingest(sock, message('111@g.us', 'DROPPED'))).toBe('queued');
  expect(state.outbox.due(20_000, 10)[0]?.albumName).toBe('Family');
  expect((await drain(state, restored).tickAt(20_000)).uploaded).toBe(1);
  expect(seen.filter((r) => r.path === '/api/assets').map((r) => r.key)).toEqual(['alice-key']);
});

it.each([1, 10])('schedules later healthy work while another target is stalled (batch %s)', async (batchSize) => {
  const state = stores(); const { ingest } = ingress(state);
  await ingest.ingest(sock, message('111@g.us', 'HOLD-ALICE'));
  const registry = new TargetRegistry(url, routing());
  const worker = startDrain({ outbox: state.outbox, getImmich: (id) => registry.get(id), logger, batchSize,
    baseBackoffMs: 10, maxBackoffMs: 100, intervalMs: 20 });
  try {
    await vi.waitFor(() => expect(heldAlice).toBeTypeOf('function'));
    await ingest.ingest(sock, message('222@g.us', 'LATE-BOB'));
    await vi.waitFor(() => expect(state.dedup.has('222@g.us:LATE-BOB', 'bob')).toBe(true), { timeout: 1000, interval: 10 });
    expect(state.outbox.has('111@g.us:HOLD-ALICE', 'alice')).toBe(true);
    expect(seen.filter((r) => r.key === 'alice-key' && r.path === '/api/assets')).toHaveLength(1);
  } finally { heldAlice?.(); heldAlice = undefined; await worker.stop(); }
});


it.each(['done', undefined])('rewrites reaction retries using the captured destination after reassignment and cleanup (stored=%s)', async (storedEmoji) => {
  const state = stores(); await ingress(state).ingest.ingest(sock, message('111@g.us', 'REACTION'));
  await drain(state).tickAt(10_000);
  const store = new ReactionStore(state.db, { captured: 'wait', stored: storedEmoji });
  const key = { remoteJid: '111@g.us', id: 'REACTION' };
  store.add('111@g.us:REACTION', key, Date.now(), 'alice');
  expect(store.next(Date.now(), ['111@g.us'])).toMatchObject({ stage: storedEmoji ? 'stored' : 'captured' });
  store.remove('111@g.us:REACTION');
  const reactor = createReactor({ store, logger, targetForGroup: () => 'bob' });
  try {
    const socket = { ws: { isOpen: true, on: vi.fn(), off: vi.fn() }, relayMessage: vi.fn() } as never;
    reactor.connect(socket, ['111@g.us']);
    expect(reactor.updateOutgoing({ reactionMessage: { key, text: 'wait' } }).reactionMessage?.text).toBe(storedEmoji ?? 'wait');
    expect(reactor.updateOutgoing({ reactionMessage: { key: { ...key, id: 'unknown' }, text: 'wait' } }).reactionMessage?.text).toBe('');
    reactor.setGroups(socket, []);
    expect(reactor.updateOutgoing({ reactionMessage: { key, text: 'wait' } }).reactionMessage?.text).toBe('');
  } finally { reactor.stop(); }
});


it('loads a healthy account and captures both destinations when another key file is missing', async () => {
  writeFileSync(join(dir, 'bob.key'), 'bob-key', { mode: 0o600 });
  const configFile = join(dir, 'routing.json');
  writeFileSync(configFile, JSON.stringify({ version: 1,
    targets: { alice: { apiKeyFile: 'missing.key' }, bob: { apiKeyFile: 'bob.key' } },
    routes: { '111@g.us': { target: 'alice' }, '222@g.us': { target: 'bob' } },
  }));
  vi.stubEnv('IMMICH_ROUTING_FILE', configFile);
  const configured = loadRoutingConfig()!; const state = stores(); const { ingest } = ingress(state, configured);
  await ingest.ingest(sock, message('111@g.us', 'MISSING-KEY'));
  await ingest.ingest(sock, message('222@g.us', 'HEALTHY'));
  expect(await drain(state, configured).tickAt(10_000)).toEqual({ uploaded: 1, deferred: 1, dropped: 0 });
  expect(seen.every((r) => r.key === 'bob-key')).toBe(true);
  expect(state.outbox.has('111@g.us:MISSING-KEY', 'alice')).toBe(true);
  expect(existsSync(state.outbox.allFilePaths()[0]!)).toBe(true);
});
