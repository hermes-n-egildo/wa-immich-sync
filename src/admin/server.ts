import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { ensureDotenv, getDedupDb, getHealthFile, getOutboxDir, getWaAuthDir } from '../config.ts';
import { assertNoOverlap } from '../sync/staging.ts';
import { readBounded } from '../routing.ts';
import { AdminError, AdminStore } from './store.ts';

export interface AdminSettings { password: string; host: string; port: number; origin?: string; path: string }
export function adminSettings(): AdminSettings | undefined {
  ensureDotenv();
  const passwordFile = process.env.ADMIN_PASSWORD_FILE?.trim();
  if (!passwordFile) return undefined;
  const password = readBounded(passwordFile, 4096, true).trim();
  if (password.length < 16 || /[\r\n\0:]/.test(password)) throw new Error('ADMIN_PASSWORD_FILE must contain a private, single-line password of at least 16 characters (no colon)');
  const path = process.env.IMMICH_ROUTING_FILE?.trim();
  if (!path) throw new Error('Admin UI requires IMMICH_ROUTING_FILE in a dedicated writable private directory');
  const host = process.env.ADMIN_HOST?.trim() || '127.0.0.1';
  const port = Number(process.env.ADMIN_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid ADMIN_PORT');
  const origin = process.env.ADMIN_ORIGIN?.trim();
  if (origin) {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) throw new Error('ADMIN_ORIGIN must be an exact http(s) origin without a path');
  }
  // Guard the entire writable directory, including future key files and temp files.
  // Resolve existing parents so a directory symlink cannot bypass these checks.
  function canonical(path: string): string {
    const absolute = resolve(path);
    try { return realpathSync(absolute); } catch {
      const parent = dirname(absolute);
      if (parent === absolute) throw new Error('Cannot resolve admin storage');
      return resolve(canonical(parent), basename(absolute));
    }
  }
  assertNoOverlap(canonical(dirname(path)), [
    { label: 'outbox', path: canonical(getOutboxDir()) },
    { label: 'WhatsApp auth', path: canonical(getWaAuthDir()) },
    { label: 'media database', path: canonical(getDedupDb()) },
    { label: 'health file', path: canonical(getHealthFile()) },
    { label: 'admin password', path: canonical(passwordFile) },
  ]);
  assertNoOverlap(canonical(getOutboxDir()), [{ label: 'admin password', path: canonical(passwordFile) }]);
  return { password, host, port, origin, path: resolve(path) };
}

export async function startAdminServer(opts: {
  settings: AdminSettings;
  store: AdminStore;
  groups: () => { connected: boolean; groupsReady: boolean; groups: { jid: string; name: string }[] };
  refreshGroups?: () => Promise<void>;
  activeRevision?: string;
  beforeApply?: () => void;
  restart: () => void | Promise<void>;
}): Promise<Server> {
  const { settings, store } = opts;
  const activeRevision = opts.activeRevision ?? store.read().revision;
  const digest = (text: string) => createHash('sha256').update(text).digest();
  const credential = digest(`admin:${settings.password}`);
  let attempts = 0; let resetAt = Date.now() + 60_000;
  let restarting = false;
  let restartError: string | undefined;
  let pendingWrites = 0;
  const assets = new Map([
    ['/', ['text/html; charset=utf-8', readFileSync(new URL('./ui.html', import.meta.url))]],
    ['/app.js', ['text/javascript; charset=utf-8', readFileSync(new URL('./ui.js', import.meta.url))]],
    ['/style.css', ['text/css; charset=utf-8', readFileSync(new URL('./ui.css', import.meta.url))]],
  ] as const);
  const server = createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body));
    };
    try {
      const host = req.headers.host;
      const allowed = settings.origin ? [new URL(settings.origin).host] : [`127.0.0.1:${settings.port}`, `localhost:${settings.port}`];
      if (!host || !allowed.includes(host)) { json(403, { error: 'Use the configured admin address.' }); return; }
      const allowedOrigin = settings.origin ?? `http://${host}`;
      if ((req.headers.origin && req.headers.origin !== allowedOrigin) || req.headers['sec-fetch-site'] === 'cross-site') {
        json(403, { error: 'Open the admin page directly to make changes.' }); return;
      }
      if (Date.now() >= resetAt) { attempts = 0; resetAt = Date.now() + 60_000; }
      if (attempts >= 20) { res.setHeader('Retry-After', '60'); json(429, { error: 'Too many login attempts. Try again in a minute.' }); return; }
      const header = req.headers.authorization ?? '';
      const supplied = header.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64').toString('utf8') : '';
      if (!timingSafeEqual(credential, digest(supplied))) {
        attempts++;
        res.setHeader('WWW-Authenticate', 'Basic realm="WhatsApp to Immich", charset="UTF-8"');
        json(401, { error: 'Sign in with username admin and your admin password.' }); return;
      }
      if (req.method === 'GET' && assets.has(req.url as '/')) {
        const [type, bytes] = assets.get(req.url as '/')!;
        res.writeHead(200, { 'Content-Type': type }); res.end(bytes); return;
      }
      if (req.method === 'GET' && req.url === '/api/state') {
        const state = store.publicState();
        json(200, { ...state, ...opts.groups(), pendingRestart: state.revision !== activeRevision, restarting, restartError }); return;
      }
      if (req.method !== 'POST' || !['/api/change', '/api/apply', '/api/refresh-groups'].includes(req.url ?? '')) {
        json(404, { error: 'Not found.' }); return;
      }
      // JSON + custom header prevent cross-origin form submissions even without Origin.
      if (req.headers['x-admin-action'] !== '1' || req.headers['content-type'] !== 'application/json') {
        json(403, { error: 'Use the admin page to make changes.' }); return;
      }
      if (restarting) throw new AdminError(409, 'Restart in progress. Reload shortly.');
      const revision = req.headers['if-match'];
      if (typeof revision !== 'string') throw new AdminError(409, 'Reload the page before saving.');
      const chunks: Buffer[] = []; let size = 0;
      for await (const part of req) {
        size += Buffer.byteLength(part);
        if (size > 16_384) throw new AdminError(413, 'Request is too large.');
        chunks.push(Buffer.from(part));
      }
      let input: unknown;
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new AdminError(400, 'Invalid request.'); }
      if (restarting) throw new AdminError(409, 'Restart in progress. Reload shortly.');
      if (req.url === '/api/refresh-groups') {
        if (!opts.refreshGroups) throw new AdminError(503, 'WhatsApp group refresh is unavailable.');
        await opts.refreshGroups();
        json(200, { refreshed: true });
      } else if (req.url === '/api/change') {
        pendingWrites++;
        try { await store.change(revision, input); } finally { pendingWrites--; }
        json(200, { saved: true });
      } else {
        if (pendingWrites) throw new AdminError(409, 'A key check or settings save is in progress. Apply after it finishes.');
        if (store.read().revision !== revision) throw new AdminError(409, 'Settings changed. Reload before applying.');
        opts.beforeApply?.();
        restartError = undefined;
        restarting = true;
        res.once('finish', () => { const timer = setTimeout(() => {
          void Promise.resolve().then(opts.restart).catch((err) => {
            restarting = false;
            restartError = err instanceof AdminError ? err.message : 'Restart could not start. Check the supervisor and retry Apply.';
          });
        }, 150); timer.unref(); });
        json(200, { restarting: true });
      }
    } catch (err) {
      if (!res.writableEnded) json(err instanceof AdminError ? err.status : 500, {
        error: err instanceof AdminError ? err.message : 'Settings could not be saved. Check private storage permissions and the server logs; retry after fixing them.',
      });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(settings.port, settings.host, () => { server.off('error', reject); resolveListen(); });
  });
  return server;
}
