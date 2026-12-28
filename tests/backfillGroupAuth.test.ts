import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import AdmZip from 'adm-zip';
import Database from 'better-sqlite3';
import type { WAMessage } from '@whiskeysockets/baileys';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/sync/db.ts';
import { DedupStore } from '../src/sync/dedupStore.ts';
import { OutboxStore } from '../src/sync/outboxStore.ts';
import { ensureOutboxDirWritable } from '../src/sync/staging.ts';

/**
 * Drives the real daemon entry point with a fake WhatsApp client. Anyone can
 * create a group with any subject and add the bot to it, so a group's name must
 * never decide whether its zip archives are downloaded and imported.
 */

const APPROVED = '222@g.us';
const IMPOSTOR = '999@g.us';
const BACKFILL_NAME = 'wa-immich-backfill';

const mocks = vi.hoisted(() => ({
  startWaClient: vi.fn(),
  download: vi.fn(),
  reupload: vi.fn(),
}));

vi.mock('../src/wa/mediaReupload.ts', () => ({ requestMediaReupload: mocks.reupload }));
vi.mock('../src/wa/client.ts', () => ({ startWaClient: mocks.startWaClient }));
vi.mock('@whiskeysockets/baileys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@whiskeysockets/baileys')>()),
  downloadMediaMessage: mocks.download,
}));

function zipBuffer(): Buffer {
  const zip = new AdmZip();
  zip.addFile('IMG-20240101-WA0001.jpg', Buffer.from('fake-jpeg-bytes'));
  return zip.toBuffer();
}

function zipMessage(jid: string): WAMessage {
  return {
    key: { remoteJid: jid, id: `zip-${jid}`, fromMe: false },
    messageTimestamp: 1_700_000_000,
    message: {
      documentMessage: { fileName: 'export.zip', mimetype: 'application/zip', caption: 'Sender Album' },
    },
  } as unknown as WAMessage;
}

function fakeSock(groups: Array<{ id: string; subject: string }>) {
  return {
    groupFetchAllParticipating: vi.fn(async () => Object.fromEntries(groups.map((g) => [g.id, g]))),
    groupMetadata: vi.fn(async (jid: string) => ({ id: jid, subject: BACKFILL_NAME })),
    sendMessage: vi.fn(async () => undefined),
    updateMediaMessage: vi.fn(),
    ws: { isOpen: true, on: vi.fn() },
  };
}

let dir: string;
let dbPath: string;
let originalListeners: Map<'SIGINT' | 'SIGTERM', Set<(...args: any[]) => void>>;

beforeEach(() => {
  originalListeners = new Map((['SIGINT', 'SIGTERM'] as const).map((signal) => [signal, new Set(process.listeners(signal))]));
  dir = mkdtempSync(join(tmpdir(), 'wa-backfill-auth-'));
  dbPath = join(dir, 'synced.db');
  vi.resetModules();
  mocks.startWaClient.mockReset().mockResolvedValue(undefined);
  mocks.download.mockReset().mockResolvedValue(zipBuffer());
  mocks.reupload.mockReset().mockImplementation(async (_sock, m) => m);
  vi.stubEnv('WHITELIST_GROUPS', '111@g.us');
  vi.stubEnv('BACKFILL', 'false');
  vi.stubEnv('BACKFILL_GROUP_NAME', '');
  vi.stubEnv('BACKFILL_GROUP_JID', '');
  vi.stubEnv('IMMICH_URL', 'http://127.0.0.1:9');
  vi.stubEnv('IMMICH_API_KEY', 'test-key');
  vi.stubEnv('OUTBOX_DIR', join(dir, 'outbox'));
  vi.stubEnv('DEDUP_DB', dbPath);
  vi.stubEnv('WA_AUTH_DIR', join(dir, 'auth'));
  vi.stubEnv('HEALTH_FILE', join(dir, 'health.json'));
  vi.stubEnv('LOG_LEVEL', 'silent');
});

async function stopDaemons() {
  const handlers = process.listeners('SIGTERM').filter((handler) => !originalListeners.get('SIGTERM')!.has(handler));
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  try {
    for (const handler of handlers) handler('SIGTERM');
    if (handlers.length) await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(handlers.length));
  } finally {
    exit.mockRestore();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      for (const handler of process.listeners(signal)) if (!originalListeners.get(signal)!.has(handler)) process.off(signal, handler);
    }
  }
}

afterEach(async () => {
  await stopDaemons();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Boot src/index.ts, connect with `groups`, then deliver a zip from `from`. */
async function deliverZip(groups: Array<{ id: string; subject: string }>, from: string) {
  await import('../src/index.ts');
  await vi.waitFor(() => expect(mocks.startWaClient).toHaveBeenCalled());
  const opts = mocks.startWaClient.mock.calls[0]![0];
  const sock = fakeSock(groups);
  await opts.onReady(sock);
  await opts.onMessage(sock, zipMessage(from));
  if (process.env.BACKFILL_GROUP_JID === from) {
    await vi.waitFor(() => expect(sock.sendMessage).toHaveBeenCalledOnce());
  }

  const db = new Database(dbPath, { readonly: true });
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number };
  db.close();
  return { downloads: mocks.download.mock.calls.length, rows: n, replies: sock.sendMessage.mock.calls.length };
}

const NOTHING = { downloads: 0, rows: 0, replies: 0 };

describe('zip backfill authorization', () => {
  it('imports a zip from the exact configured group jid', async () => {
    vi.stubEnv('BACKFILL_GROUP_JID', APPROVED);
    const result = await deliverZip([{ id: APPROVED, subject: 'Any name' }], APPROVED);
    expect(result).toEqual({ downloads: 1, rows: 1, replies: 1 });
  });

  it('ignores a joined group that merely has the backfill name', async () => {
    vi.stubEnv('BACKFILL_GROUP_JID', APPROVED);
    const groups = [
      { id: IMPOSTOR, subject: BACKFILL_NAME },
      { id: APPROVED, subject: BACKFILL_NAME },
    ];
    expect(await deliverZip(groups, IMPOSTOR)).toEqual(NOTHING);
  });

  it('ignores a same-named group the bot is added to after connecting', async () => {
    vi.stubEnv('BACKFILL_GROUP_JID', APPROVED);
    expect(await deliverZip([{ id: APPROVED, subject: BACKFILL_NAME }], IMPOSTOR)).toEqual(NOTHING);
  });

  it('is off when no jid is configured, even if a legacy group name is set', async () => {
    vi.stubEnv('BACKFILL_GROUP_NAME', BACKFILL_NAME);
    expect(await deliverZip([{ id: IMPOSTOR, subject: BACKFILL_NAME }], IMPOSTOR)).toEqual(NOTHING);
  });
});

it('keeps the database and the outbox private from the moment they are created', async () => {
  const umask = process.umask(0o022);
  try {
    vi.stubEnv('BACKFILL_GROUP_JID', APPROVED);
    await deliverZip([{ id: APPROVED, subject: 'Any name' }], APPROVED);
    const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
    expect([dbPath, `${dbPath}-wal`, join(dir, 'outbox')].map(mode)).toEqual(['600', '600', '700']);
  } finally {
    process.umask(umask);
  }
});


it('routes trusted ZIP groups independently on one WhatsApp connection and ignores the legacy ZIP grant', async () => {
  for (const id of ['alice', 'bob']) writeFileSync(join(dir, id), `${id}-key`, { mode: 0o600 });
  const routingFile = join(dir, 'routing.json');
  writeFileSync(routingFile, JSON.stringify({ version: 1, targets: { alice: { apiKeyFile: 'alice' }, bob: { apiKeyFile: 'bob' } },
    routes: { '111@g.us': { target: 'alice', backfill: true }, '222@g.us': { target: 'bob', backfill: true } } }));
  vi.stubEnv('IMMICH_ROUTING_FILE', routingFile); vi.stubEnv('IMMICH_API_KEY', ''); vi.stubEnv('WHITELIST_GROUPS', '');
  vi.stubEnv('BACKFILL_GROUP_JID', IMPOSTOR);
  await import('../src/index.ts'); await vi.waitFor(() => expect(mocks.startWaClient).toHaveBeenCalledOnce());
  const opts = mocks.startWaClient.mock.calls[0]![0];
  const sock = fakeSock([{ id: '111@g.us', subject: 'A' }, { id: '222@g.us', subject: 'B' }, { id: IMPOSTOR, subject: 'A' }]);
  await opts.onReady(sock);
  await opts.onMessage(sock, zipMessage(IMPOSTOR)); expect(mocks.download).not.toHaveBeenCalled();
  await opts.onMessage(sock, zipMessage('111@g.us')); await opts.onMessage(sock, zipMessage('222@g.us'));
  await vi.waitFor(() => expect(sock.sendMessage).toHaveBeenCalledTimes(2));
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare('SELECT target_id, file_path, album_name FROM outbox ORDER BY target_id').all() as { target_id: string; file_path: string; album_name: string }[];
    expect(rows.map((r) => r.target_id)).toEqual(['alice', 'bob']); expect(rows[0]!.file_path).not.toBe(rows[1]!.file_path);
    expect(rows.map((r) => r.album_name)).toEqual(['Sender Album', 'Sender Album']); expect(mocks.download).toHaveBeenCalledTimes(2);
  } finally { db.close(); }
});


it.each([true, false])('recovers an expired routed ZIP only with backfill permission (%s)', async (allowed) => {
  writeFileSync(join(dir, 'alice'), 'fake-key', { mode: 0o600 });
  const file = join(dir, 'routing.json');
  writeFileSync(file, JSON.stringify({ version: 1, targets: { alice: { apiKeyFile: 'alice' } },
    routes: { [APPROVED]: { target: 'alice', backfill: allowed } } }));
  vi.stubEnv('IMMICH_ROUTING_FILE', file);
  // The legacy grant must not bypass a denied route.
  vi.stubEnv('BACKFILL_GROUP_JID', APPROVED);
  mocks.download.mockImplementation(async (m, _kind, _opts, { reuploadRequest }) => {
    await reuploadRequest(m);
    return zipBuffer();
  });
  await import('../src/index.ts');
  await vi.waitFor(() => expect(mocks.startWaClient).toHaveBeenCalledOnce());
  const opts = mocks.startWaClient.mock.calls[0]![0];
  const sock = fakeSock([{ id: APPROVED, subject: 'Approved' }]);
  await opts.onReady(sock);
  await opts.onMessage(sock, zipMessage(APPROVED));
  if (allowed) await vi.waitFor(() => expect(sock.sendMessage).toHaveBeenCalledOnce());
  expect(mocks.reupload).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(mocks.download).toHaveBeenCalledTimes(allowed ? 1 : 0);
  const db = new Database(dbPath, { readonly: true });
  try {
    expect(db.prepare('SELECT target_id FROM outbox').all()).toEqual(allowed ? [{ target_id: 'alice' }] : []);
  } finally { db.close(); }
});

it('retains a failed routed ZIP recovery as an import failure without queueing or claiming success', async () => {
  writeFileSync(join(dir, 'alice'), 'fake-key', { mode: 0o600 });
  const file = join(dir, 'routing.json');
  writeFileSync(file, JSON.stringify({ version: 1, targets: { alice: { apiKeyFile: 'alice' } },
    routes: { [APPROVED]: { target: 'alice', backfill: true } } }));
  vi.stubEnv('IMMICH_ROUTING_FILE', file);
  mocks.reupload.mockRejectedValue(new Error('the phone could not upload the expired media again'));
  mocks.download.mockImplementation(async (m, _kind, _opts, { reuploadRequest }) => {
    await reuploadRequest(m);
    return zipBuffer();
  });
  await import('../src/index.ts');
  await vi.waitFor(() => expect(mocks.startWaClient).toHaveBeenCalledOnce());
  const opts = mocks.startWaClient.mock.calls[0]![0];
  const sock = fakeSock([{ id: APPROVED, subject: 'Approved' }]);
  await opts.onReady(sock);
  await opts.onMessage(sock, zipMessage(APPROVED));
  await vi.waitFor(() => expect(sock.sendMessage).toHaveBeenCalledOnce());
  expect(mocks.reupload).toHaveBeenCalled();
  expect(sock.sendMessage.mock.calls[0]).toEqual(expect.arrayContaining([APPROVED, expect.objectContaining({ text: expect.stringContaining('the phone could not upload') })]));
  const db = new Database(dbPath, { readonly: true });
  try { expect(db.prepare('SELECT COUNT(*) AS n FROM outbox').get()).toEqual({ n: 0 }); } finally { db.close(); }
});


it('keeps a replayed ZIP submission with its original account and permits a fresh submission for a new owner', async () => {
  for (const id of ['alice', 'bob']) writeFileSync(join(dir, id), `${id}-key`, { mode: 0o600 });
  const file = join(dir, 'routing.json');
  const route = (target: string) => writeFileSync(file, JSON.stringify({ version: 1,
    targets: { alice: { apiKeyFile: 'alice' }, bob: { apiKeyFile: 'bob' } },
    routes: { [APPROVED]: { target, backfill: true } } }));
  vi.stubEnv('IMMICH_ROUTING_FILE', file);
  const connect = async () => {
    const count = mocks.startWaClient.mock.calls.length;
    await import('../src/index.ts');
    await vi.waitFor(() => expect(mocks.startWaClient).toHaveBeenCalledTimes(count + 1));
    const opts = mocks.startWaClient.mock.calls.at(-1)![0];
    const sock = fakeSock([{ id: APPROVED, subject: 'Approved' }]); await opts.onReady(sock);
    return { opts, sock };
  };
  route('alice'); const first = await connect();
  await first.opts.onMessage(first.sock, zipMessage(APPROVED));
  await vi.waitFor(() => expect(first.sock.sendMessage).toHaveBeenCalledOnce());
  route('bob'); vi.resetModules(); const second = await connect();
  await second.opts.onMessage(second.sock, zipMessage(APPROVED));
  const fresh = zipMessage(APPROVED); fresh.key.id = 'new-zip-submission';
  await second.opts.onMessage(second.sock, fresh);
  await vi.waitFor(() => expect(second.sock.sendMessage).toHaveBeenCalledOnce());
  expect(mocks.download).toHaveBeenCalledTimes(2);
  const db = new Database(dbPath, { readonly: true });
  try { expect(db.prepare('SELECT target_id FROM outbox ORDER BY target_id').all()).toEqual([{ target_id: 'alice' }, { target_id: 'bob' }]); }
  finally { db.close(); }
});

it.each(['before', 'during', 'after-failure'])('pins a legacy ZIP album resolved %s download, including replay after routing enablement', async (lookupOrder) => {
  vi.stubEnv('BACKFILL_GROUP_JID', APPROVED);
  let failDownload!: (err: Error) => void;
  mocks.download.mockImplementationOnce(() => new Promise((_, reject) => { failDownload = reject; }));
  await import('../src/index.ts'); await vi.waitFor(() => expect(mocks.startWaClient).toHaveBeenCalledOnce());
  const opts = mocks.startWaClient.mock.calls[0]![0];
  const sock = fakeSock([{ id: '111@g.us', subject: 'Original album' }, { id: APPROVED, subject: 'ZIP' }]);
  if (lookupOrder === 'before') await opts.onReady(sock);
  const message = zipMessage(APPROVED); delete message.message!.documentMessage!.caption;
  await opts.onMessage(sock, message); await vi.waitFor(() => expect(failDownload).toBeTypeOf('function'));
  if (lookupOrder === 'during') await opts.onReady(sock);
  failDownload(new Error('synthetic download failure'));
  // The failed ZIP summary itself waits for an open connection, so let the
  // rejection settle before opening it instead of waiting for that summary.
  if (lookupOrder === 'after-failure') {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await opts.onReady(sock);
  }
  await vi.waitFor(() => expect(sock.sendMessage).toHaveBeenCalledOnce());
  const firstDb = new Database(dbPath, { readonly: true });
  try { expect(firstDb.prepare('SELECT target_id, album_name FROM wa_capture_destinations').get()).toEqual({ target_id: 'default', album_name: 'Original album' }); }
  finally { firstDb.close(); }
  await stopDaemons(); vi.resetModules();
  writeFileSync(join(dir, 'key'), 'test-key', { mode: 0o600 });
  const routingFile = join(dir, 'routing.json');
  writeFileSync(routingFile, JSON.stringify({ version: 1, targets: { default: { apiKeyFile: 'key' } },
    routes: { [APPROVED]: { target: 'default', album: 'New album', backfill: true } } }));
  vi.stubEnv('IMMICH_ROUTING_FILE', routingFile);
  await import('../src/index.ts'); await vi.waitFor(() => expect(mocks.startWaClient).toHaveBeenCalledTimes(2));
  const replayOpts = mocks.startWaClient.mock.calls[1]![0]; const replaySock = fakeSock([{ id: APPROVED, subject: 'ZIP' }]);
  await replayOpts.onReady(replaySock); await replayOpts.onMessage(replaySock, message);
  await vi.waitFor(() => expect(replaySock.sendMessage).toHaveBeenCalledOnce());
  const db = new Database(dbPath, { readonly: true });
  try { expect(db.prepare('SELECT album_name FROM outbox').get()).toEqual({ album_name: 'Original album' }); } finally { db.close(); }
});

it.each(['owned-after-rollback', 'redirect-after-rollback', 'never-routed-legacy', 'owned-live-cli', 'redirect-live-cli'])('preserves default-account policy: %s', async (mode) => {
  const liveCli = mode.endsWith('live-cli');
  const received: string[] = []; const writes: string[] = [];
  const sink = createServer((req, res) => { received.push(req.url!); req.resume(); res.end('{}'); });
  sink.listen(0, '127.0.0.1'); await once(sink, 'listening');
  const origin = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain synthetic request */ }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/assets') {
      if (mode.startsWith('redirect')) res.writeHead(307, { location: `http://127.0.0.1:${(sink.address() as { port: number }).port}/capture` }).end();
      else res.end(JSON.stringify({ id: 'asset', status: 'created' }));
    } else if (req.url === '/api/users/me') res.end(JSON.stringify({ id: 'original-owner' }));
    else if (req.url === '/api/albums') res.end(JSON.stringify([
      { id: 'foreign', albumName: 'Sender Album', ownerId: 'someone-else' },
      { id: 'owned', albumName: 'Sender Album', ownerId: 'original-owner' },
    ]));
    else { writes.push(req.url!); res.end(JSON.stringify([{ id: 'asset', success: true }])); }
  });
  origin.listen(0, '127.0.0.1'); await once(origin, 'listening');
  vi.stubEnv('IMMICH_URL', `http://127.0.0.1:${(origin.address() as { port: number }).port}`);
  vi.stubEnv('BACKFILL_GROUP_JID', APPROVED);
  const file = join(dir, 'routing.json');
  if (mode !== 'never-routed-legacy') {
    writeFileSync(join(dir, 'key'), 'test-key', { mode: 0o600 });
    writeFileSync(file, JSON.stringify({ version: 1, targets: { default: { apiKeyFile: 'key' } }, routes: { [APPROVED]: { target: 'default', backfill: true } } }));
    if (!liveCli) vi.stubEnv('IMMICH_ROUTING_FILE', file);
  }
  if (liveCli) vi.stubEnv('DRAIN_INTERVAL_MS', '20');
  try {
    await import('../src/index.ts'); await vi.waitFor(() => expect(mocks.startWaClient).toHaveBeenCalledOnce());
    const opts = mocks.startWaClient.mock.calls[0]![0]; const sock = fakeSock([{ id: APPROVED, subject: 'ZIP' }]);
    await opts.onReady(sock);
    if (liveCli) {
      const folder = join(dir, 'export'); mkdirSync(folder); writeFileSync(join(folder, 'p.jpg'), 'synthetic CLI media');
      execFileSync(process.execPath, [resolve('node_modules/tsx/dist/cli.mjs'), 'scripts/import-export.ts', folder, '--target', 'default', '--album', 'Sender Album'],
        { env: { ...process.env, IMMICH_ROUTING_FILE: file }, timeout: 10_000 });
      expect(mocks.startWaClient).toHaveBeenCalledOnce();
    } else {
      await opts.onMessage(sock, zipMessage(APPROVED));
      await vi.waitFor(() => expect(sock.sendMessage).toHaveBeenCalledOnce());
      await stopDaemons(); vi.resetModules(); vi.stubEnv('IMMICH_ROUTING_FILE', '');
      await import('../src/index.ts'); await vi.waitFor(() => expect(mocks.startWaClient).toHaveBeenCalledTimes(2));
    }
    const db = new Database(dbPath, { readonly: true });
    try {
      if (mode.startsWith('redirect')) {
        await vi.waitFor(() => expect((db.prepare('SELECT attempts FROM outbox').get() as { attempts: number } | undefined)?.attempts).toBeGreaterThanOrEqual(1));
        expect(received).toEqual([]); expect(db.prepare('SELECT COUNT(*) AS n FROM synced').get()).toEqual({ n: 0 });
      } else {
        await vi.waitFor(() => expect(db.prepare('SELECT COUNT(*) AS n FROM synced').get()).toEqual({ n: 1 }));
        expect(writes).toEqual([mode === 'never-routed-legacy' ? '/api/albums/foreign/assets' : '/api/albums/owned/assets']);
      }
    } finally { db.close(); }
  } finally {
    await stopDaemons();
    await Promise.all([origin, sink].map((server) => new Promise<void>((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve()); server.closeAllConnections();
    })));
  }
});

it('distinguishes a missing staging mount from HTTP401 in the real daemon and status without upstream body leaks', async () => {
  const origin = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    res.setHeader('content-type', 'application/json');
    if (Buffer.concat(chunks).toString().includes('auth-bytes')) { res.statusCode = 401; res.end(JSON.stringify({ message: 'private upstream echo test-key' })); }
    else res.end(JSON.stringify({ id: 'asset', status: 'created' }));
  });
  origin.listen(0, '127.0.0.1'); await once(origin, 'listening');
  vi.stubEnv('IMMICH_URL', `http://127.0.0.1:${(origin.address() as { port: number }).port}`);
  const staging = join(dir, 'outbox'); await ensureOutboxDirWritable(staging, []);
  const seedDb = openDb(dbPath); new DedupStore(seedDb); const outbox = new OutboxStore(seedDb);
  try {
    for (const [i, id] of ['AUTH', 'MISSING', 'HEALTHY'].entries()) {
      const filePath = id === 'MISSING' ? join(staging, 'absent-mount', 'p.jpg') : join(staging, id);
      if (id !== 'MISSING') writeFileSync(filePath, id === 'AUTH' ? 'auth-bytes' : 'healthy-bytes');
      outbox.enqueue({ messageId: `111@g.us:${id}`, groupJid: '111@g.us', albumName: '', filePath,
        fileName: 'p.jpg', mimeType: 'image/jpeg', capturedAt: 1, createdAt: i + 1 });
    }
  } finally { seedDb.close(); }
  try {
    await import('../src/index.ts'); await vi.waitFor(() => expect(mocks.startWaClient).toHaveBeenCalledOnce());
    const db = new Database(dbPath, { readonly: true });
    try {
      await vi.waitFor(() => expect(db.prepare('SELECT COUNT(*) AS n FROM synced').get()).toEqual({ n: 1 }));
      const rows = db.prepare('SELECT message_id, last_error FROM outbox ORDER BY message_id').all();
      expect(rows).toEqual([
        { message_id: '111@g.us:AUTH', last_error: 'Immich upload failed (HTTP 401); queued for retry' },
        { message_id: '111@g.us:MISSING', last_error: 'staged directory missing' },
      ]);
      const output = execFileSync(process.execPath, [resolve('node_modules/tsx/dist/cli.mjs'), 'scripts/status.ts'], { env: process.env, encoding: 'utf8', timeout: 10_000 });
      expect(output).toMatch(/staged directory missing|Immich upload failed \(HTTP 401\)/);
      expect(output).not.toContain('test-key'); expect(output).not.toContain('private upstream echo');
    } finally { db.close(); }
  } finally {
    await stopDaemons();
    await new Promise<void>((resolve, reject) => { origin.close((err) => err ? reject(err) : resolve()); origin.closeAllConnections(); });
  }
});
