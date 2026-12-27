import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import makeWASocket, {
  AuthFileCorruptError,
  DisconnectReason,
  fetchLatestBaileysVersion,
  proto,
  useMultiFileAuthState,
  type BaileysEventMap,
  type SignalKeyStore,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import type { Logger } from '../logger.ts';
import { startStallWatchdog } from '../util/stallWatchdog.ts';
import { backoffDelayMs } from '../util/backoff.ts';
import { makeDirPrivate } from '../util/access.ts';
import { assertUsableCreds, prepareAuthDir, protectBackups, recoverCreds } from './authUpgrade.ts';

/**
 * A healthy Baileys link exchanges keepalive frames every ~30s. Total inbound
 * silence for this long means the socket died without a close event (zombie);
 * the server keeps pushing messages into it and they are lost forever.
 */
const STALL_TIMEOUT_MS = 10 * 60_000;
const STALL_CHECK_MS = 60_000;

/**
 * Reconnect backoff. A flat retry interval turns a sustained WhatsApp-side
 * rejection (e.g. the 405 storm on 2026-07-28) into a tight loop hammering the
 * account — which this bot number shares with other services. Back off
 * exponentially with jitter instead, and reset once a link actually opens.
 */
const RECONNECT_BASE_MS = 3_000;
const RECONNECT_MAX_MS = 5 * 60_000;
const RECONNECT_JITTER = 0.3;

export interface WaClientOptions {
  authDir: string;
  /** Request WhatsApp history sync on link (enables best-effort backfill). */
  syncFullHistory: boolean;
  logger: Logger;
  /** Called for every live message (messages.upsert, type 'notify'). */
  onMessage: (sock: WASocket, m: WAMessage) => Promise<void> | void;
  /** Called with each batch of synced history messages (messaging-history.set). */
  onHistory?: (sock: WASocket, messages: WAMessage[]) => Promise<void> | void;
  /**
   * Called once the connection opens. May be async (src/index.ts's resolves
   * groups and seeds the backfill cursor) — the call site awaits nothing, so
   * a returned promise is handled the same way `tick()` is in drain.ts and
   * src/index.ts: `void`'d with a `.catch`, not left to become an unhandled
   * rejection.
   */
  onReady?: (sock: WASocket) => void | Promise<void>;
  /**
   * Consecutive failed connect attempts, used to space out reconnects.
   * Set internally when re-entering after a disconnect; callers pass nothing.
   */
  reconnectAttempt?: number;
  /**
   * Called each time a reconnect is scheduled, with the 1-based consecutive
   * attempt number. A link that keeps bouncing is the one WhatsApp-side fault
   * the WhatsApp alert channel can still report — a link that is fully down
   * cannot send anything, which is what the Docker healthcheck covers instead.
   */
  onReconnectScheduled?: (info: { attempt: number; delayMs: number; statusCode?: number }) => void;
  /**
   * Called on every inbound WebSocket frame — keepalives included, which
   * Baileys exchanges roughly every 30s on a healthy link. This is a
   * link-liveness signal, distinct from onMessage/onReady: those fire only
   * on actual chat traffic or a fresh connection, so a quiet whitelisted
   * chat makes them go stale even while the link itself is fine. The stall
   * watchdog above still forces a reconnect after 10 minutes of total frame
   * silence, so a genuinely dead link lets this go stale too.
   */
  onFrame?: () => void;
  /**
   * Called with every message just before it is encrypted, including when a
   * member's device asks for one again. Returns what to send. Must not throw.
   */
  updateOutgoing?: (message: proto.IMessage) => proto.IMessage;
}

/**
 * Start (and auto-reconnect) a Baileys WhatsApp socket as an additional
 * linked device. Auth state is persisted under `authDir`.
 */
export async function startWaClient(opts: WaClientOptions): Promise<WASocket> {
  // Reset by a successful 'open' so a healthy link always reconnects promptly.
  let reconnectAttempt = opts.reconnectAttempt ?? 0;

  // Baileys creates its login files with the default mode, which would leave
  // them readable by every user on the host. The daemon has already done this;
  // the pairing and group listing scripts have not.
  process.umask(0o077);

  const isPrivate = makeDirPrivate(opts.authDir);
  if (!isPrivate) {
    opts.logger.warn(
      { authDir: opts.authDir },
      'other users may be able to access the login data; the user this runs as must own it',
    );
  }
  const { state, saveCreds } = await loadLogin(opts);
  // A connection can go on writing after it closed. The next one waits for writes
  // in progress and new ones are refused, or an old key could replace a newer one.
  // A message whose key was refused was not confirmed, so it is delivered again.
  let closed = false;
  const writes = new Set<Promise<void>>();
  let last: Promise<unknown> = Promise.resolve();
  const save = (files: string[], write: () => Promise<void>): Promise<void> => {
    const names = files.map((file) => file.replace(/[/\\]/g, '__').replace(/:/g, '-')); // as Baileys does
    // One save at a time, so that no other one changes the files after they are prepared.
    const saving = last.then(async () => {
      const damaged = await protectBackups(opts.authDir, names);
      if (damaged.length > 0) opts.logger.warn({ damaged }, 'set aside login files that were damaged while running');
      if (!isPrivate) await createPrivate(opts.authDir, names);
      await write();
    });
    const done = saving.catch(() => {}).finally(() => writes.delete(done));
    writes.add(done);
    last = done;
    return saving;
  };
  const keys: SignalKeyStore = {
    ...state.keys,
    set: async (data) => {
      if (closed) throw new Error('not saving keys of a closed connection');
      const files = Object.entries(data).flatMap(([type, values]) =>
        Object.keys(values).filter((id) => values[id]).map((id) => `${type}-${id}.json`),
      );
      await save(files, async () => state.keys.set(data));
    },
    // As above, without quoting the file: Baileys logs these errors itself.
    get: async (type, ids) => {
      try {
        return await state.keys.get(type, ids);
      } catch (err) {
        if (!(err instanceof AuthFileCorruptError)) throw err;
        throw new Error(`login data file ${err.path} is damaged; it is set aside at the next connection`);
      }
    },
  };
  // Keep Baileys' own logging quiet; our app logger handles the useful events.
  const waLogger = pino({ level: 'warn' });

  // Use the current WhatsApp-web protocol version; a stale one is rejected (405).
  const { version } = await fetchLatestBaileysVersion();
  opts.logger.info({ waVersion: version.join('.') }, 'using WhatsApp web version');

  const sock = makeWASocket({
    version,
    auth: { ...state, keys },
    logger: waLogger,
    syncFullHistory: opts.syncFullHistory,
    // Baileys 7 drops FULL history unless told otherwise, even when it was
    // requested above. The other types stay on without backfill: they carry the
    // LID mappings 7.x needs to decrypt, and their messages are ignored because
    // no onHistory handler is registered.
    shouldSyncHistoryMessage: ({ syncType }) =>
      opts.syncFullHistory || syncType !== proto.HistorySync.HistorySyncType.FULL,
    markOnlineOnConnect: false,
    patchMessageBeforeSending: (message) => opts.updateOutgoing?.(message) ?? message,
  });

  // Every save writes the complete credentials, so a later one makes up for a
  // failed one. Unhandled, the rejection would end the process.
  sock.ev.on('creds.update', () => {
    void save(['creds.json'], saveCreds).catch((err: Error) =>
      opts.logger.error(
        { err: err.message, authDir: opts.authDir },
        'could not save the WhatsApp login data; the directory must be writable and have free space',
      ),
    );
  });

  const watchdog = startStallWatchdog({
    timeoutMs: STALL_TIMEOUT_MS,
    checkEveryMs: STALL_CHECK_MS,
    onStall: (idleMs) => {
      opts.logger.warn({ idleMs }, 'stall watchdog: no inbound frames — forcing reconnect');
      sock.end(new Error('stall watchdog'));
    },
  });
  sock.ws.on('message', () => {
    watchdog.touch();
    try {
      opts.onFrame?.();
    } catch (err) {
      // Synchronous handler on the raw WebSocket, outside Baileys' own
      // event emitter — a throw here would escape uncaught. Same shape as
      // onReconnectScheduled's guard below: an alerting/stamping failure
      // must not turn into a dead link.
      opts.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'onFrame threw',
      );
    }
  });

  sock.ev.on('connection.update', (update) => {
    const { connection, qr, lastDisconnect } = update;

    if (qr) {
      opts.logger.info('Scan this QR in WhatsApp → Linked Devices → Link a device');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      reconnectAttempt = 0;
      opts.logger.info('WhatsApp connection open');
      // This 'connection.update' handler is synchronous, and onReady's own
      // internal try/catch (group resolution, in src/index.ts) does not
      // cover everything it does afterwards — e.g. dedup.newestByGroup() is
      // a synchronous better-sqlite3 call outside any try. An uncaught throw
      // there would reject the promise onReady returns; left unhandled here,
      // that becomes an unhandled promise rejection that kills the process
      // under `restart: always` (docker-compose.yml). Same fix shape as
      // drain's loop() wrapping tick(): void the call, catch and log.
      void Promise.resolve(opts.onReady?.(sock)).catch((err) => {
        opts.logger.error(err, 'onReady handler failed');
      });
    }

    if (connection === 'close') {
      watchdog.stop();
      // While catching up after being offline, Baileys holds messages back that
      // it has already confirmed to WhatsApp, and drops them after this event.
      // They would not be sent again.
      sock.ev.flush();
      closed = true;
      // It also removes all listeners after this event, but can still be handing
      // over a message: it confirms one first and waits for that to be sent.
      queueMicrotask(() => sock.ev.process(deliver));
      const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
        ?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      opts.logger.warn({ statusCode, loggedOut }, 'WhatsApp connection closed');

      if (loggedOut) {
        opts.logger.error('Logged out by WhatsApp. Delete the auth dir and re-run `npm run pair`.');
        return;
      }
      // Transient disconnect: recreate the socket (listeners re-register), once
      // this one has finished saving the login data the next will read.
      scheduleReconnect(opts, reconnectAttempt, { statusCode, after: () => Promise.all(writes) });
    }
  });

  const onUpsert = async ({ messages, type }: BaileysEventMap['messages.upsert']): Promise<void> => {
    // 'notify' = fresh live messages. 'append' = messages delivered on
    // (re)connect / buffer flush — offline-queued and recent items that the
    // timing-out initial history sync never delivers. Process both so a missed
    // window self-heals; dedup (by key, pre-download) skips already-synced ones.
    if (type !== 'notify' && type !== 'append') return;
    for (const m of messages) {
      try {
        await opts.onMessage(sock, m);
      } catch (err) {
        opts.logger.error(err, 'onMessage handler failed');
      }
    }
  };
  const onHistory = async ({ messages }: BaileysEventMap['messaging-history.set']): Promise<void> => {
    try {
      await opts.onHistory?.(sock, messages);
    } catch (err) {
      opts.logger.error(err, 'onHistory handler failed');
    }
  };
  const deliver = (events: Partial<BaileysEventMap>): void => {
    if (events['messages.upsert']) void onUpsert(events['messages.upsert']);
    if (events['messaging-history.set']) void onHistory(events['messaging-history.set']);
  };
  sock.ev.process(deliver);

  return sock;
}

/**
 * Read the saved login data, repairing and converting it first. If any of it
 * fails, there is no connection, and WhatsApp keeps the messages: received
 * without the keys, or with nowhere to save them, they could be lost.
 */
async function loadLogin({ authDir, logger }: WaClientOptions): ReturnType<typeof useMultiFileAuthState> {
  const unreadable = (err: NodeJS.ErrnoException): never => {
    // Not the original error: for a damaged file it quotes part of the content,
    // which would put a piece of the login secrets in the log.
    const file = err.path ? basename(err.path) : 'the login data';
    throw new Error(
      err instanceof AuthFileCorruptError
        ? `${file} in ${authDir} is damaged and there is no good backup; ` +
          'delete the directory and run `npm run pair` again'
        : `cannot read ${file} in ${authDir} (${err.code ?? err.name})`,
    );
  };
  // First, because without credentials there is no use in touching the rest.
  if (await recoverCreds(authDir).catch(unreadable)) {
    logger.warn('creds.json was damaged, not readable or not paired; set aside as creds.json.damaged and using another copy');
  }
  await assertUsableCreds(authDir).catch(unreadable);
  const { upgraded, damaged } = await prepareAuthDir(authDir).catch((err: NodeJS.ErrnoException) => {
    throw new Error(
      `cannot prepare ${err.path ? basename(err.path) : 'the login data'} in ${authDir} (${err.code ?? err.name}); ` +
        'the directory must be writable and have free space',
    );
  });
  if (damaged.length > 0) {
    logger.warn({ damaged }, 'set aside damaged login files; they are restored from a backup or exchanged again');
  }
  if (upgraded) logger.info('login data upgraded for Baileys 7');
  return useMultiFileAuthState(authDir).catch(unreadable);
}

/**
 * Create the temporary files Baileys will save these through, readable only by us.
 * It cannot be told the mode of new files, but keeps that of one already there.
 */
async function createPrivate(authDir: string, files: string[]): Promise<void> {
  for (const file of files) {
    await writeFile(join(authDir, `${file}.tmp`), '', { flag: 'a', mode: 0o600 });
  }
}

/**
 * Connect again, after a delay that grows with the number of `failures` in a row
 * so that a persistent rejection cannot become a storm. If that fails before
 * there is a socket, as when the login data cannot be read, no close event would
 * follow, so it schedules the next attempt itself. Uploads go on meanwhile, and
 * the health check reports the missing link.
 */
function scheduleReconnect(
  opts: WaClientOptions,
  failures: number,
  { statusCode, after }: { statusCode?: number; after?: () => Promise<unknown> } = {},
): void {
  const attempt = failures + 1;
  const delayMs = backoffDelayMs(failures, {
    baseMs: RECONNECT_BASE_MS,
    maxMs: RECONNECT_MAX_MS,
    jitterRatio: RECONNECT_JITTER,
  });
  opts.logger.info({ attempt, delayMs }, 'scheduling WhatsApp reconnect');
  try {
    opts.onReconnectScheduled?.({ attempt, delayMs, statusCode });
  } catch (err) {
    // Called from inside Baileys' event emitter; a throw here would escape into
    // it and skip the reconnect scheduled below, turning an alerting failure
    // into a dead link.
    opts.logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'onReconnectScheduled threw');
  }
  setTimeout(() => {
    void (async () => {
      try {
        await after?.();
        await startWaClient({ ...opts, reconnectAttempt: attempt });
      } catch (err) {
        opts.logger.error(err, 'reconnect failed');
        scheduleReconnect(opts, attempt);
      }
    })();
  }, delayMs);
}
