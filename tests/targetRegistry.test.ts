import { afterEach, expect, it, vi } from 'vitest';
import { TargetRegistry } from '../src/immich/targetRegistry.ts';
import type { RoutingConfig } from '../src/routing.ts';
import { createServer } from 'node:http';
import { once } from 'node:events';

const routing: RoutingConfig = { files: [], routes: new Map(), targets: new Map([['alice', 'alice-key'], ['bob', 'bob-key']]) };
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function fakeHttp(delayMs: number) {
  vi.useFakeTimers();
  // Drive the same deadline/abort contract using the virtual clock, so slow
  // upload coverage does not need a 31-second wall-clock wait in every CI run.
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('request expired', 'TimeoutError')), ms);
    return controller.signal;
  });
  vi.stubGlobal('fetch', vi.fn((_input: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const finish = () => { init?.signal?.removeEventListener('abort', abort); resolve(Response.json({ id: 'asset', status: 'created' })); };
    const timer = setTimeout(finish, delayMs);
    const abort = () => { clearTimeout(timer); reject(init?.signal?.reason); };
    init?.signal?.addEventListener('abort', abort, { once: true });
  })));
  return timeout;
}
const meta = { messageId: '111@g.us:LONG', fileName: 'video.mp4', mimeType: 'video/mp4', timestamp: new Date(1000) };

it('allows a routed video upload to exceed 30 seconds with the default upload budget', async () => {
  const timeout = fakeHttp(31_000);
  const upload = new TargetRegistry('http://fixture.test/subpath', routing).get('alice').uploadBlob(new Blob(['video']), meta);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(await upload).toEqual({ assetId: 'asset', status: 'created' });
  expect(timeout).toHaveBeenCalledWith(900_000);
});

it('honors an operator upload deadline while retaining short metadata deadlines', async () => {
  vi.stubEnv('IMMICH_UPLOAD_TIMEOUT_MS', '60000'); const timeout = fakeHttp(31_000);
  const client = new TargetRegistry('http://fixture.test', routing).get('bob');
  const upload = client.uploadBlob(new Blob(['video']), meta);
  await vi.advanceTimersByTimeAsync(31_000); await expect(upload).resolves.toHaveProperty('assetId', 'asset');
  expect(timeout).toHaveBeenLastCalledWith(60_000);
  const ping = client.ping().then(() => 'unexpected', () => 'expired');
  await vi.advanceTimersByTimeAsync(30_000); expect(await ping).toBe('expired');
  expect(timeout).toHaveBeenLastCalledWith(30_000);
});

it('still aborts a stalled upload at its configured deadline', async () => {
  vi.stubEnv('IMMICH_UPLOAD_TIMEOUT_MS', '1000'); fakeHttp(31_000);
  const result = new TargetRegistry('http://fixture.test', routing).get('alice').uploadBlob(new Blob(['video']), meta)
    .then(() => 'unexpected', () => 'expired');
  await vi.advanceTimersByTimeAsync(1000); expect(await result).toBe('expired');
});

it.each(['upload', 'metadata'])('rejects %s redirects without sending any request to the redirect destination', async (operation) => {
  const received: string[] = [];
  const destination = createServer((req, res) => { received.push(req.url!); req.resume(); res.end('{}'); });
  const origin = createServer((req, res) => {
    req.resume(); req.on('end', () => {
      res.writeHead(307, { location: `http://127.0.0.1:${(destination.address() as { port: number }).port}/capture` }); res.end();
    });
  });
  destination.listen(0, '127.0.0.1'); await once(destination, 'listening');
  origin.listen(0, '127.0.0.1'); await once(origin, 'listening');
  try {
    const client = new TargetRegistry(`http://127.0.0.1:${(origin.address() as { port: number }).port}`, routing).get('alice');
    await expect(operation === 'upload' ? client.uploadBlob(new Blob(['synthetic-media']), meta) : client.ping()).rejects.toThrow();
    expect(received).toEqual([]);
  } finally {
    await Promise.all([origin, destination].map((server) => new Promise<void>((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve()); server.closeAllConnections();
    })));
  }
});
