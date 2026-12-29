import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  proto,
  type BaileysEventMap,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import { createWaLogger, type Logger } from '../logger.ts';
import { startStallWatchdog } from '../util/stallWatchdog.ts';
import { backoffDelayMs } from '../util/backoff.ts';
import { openLogin } from './login.ts';

/**
 * A healthy Baileys link exchanges keepalive frames every ~30s. Total inbound
 * silence for this long means the socket died without a close event (zombie);
 * the server keeps pushing messages into it and they are lost forever.
 */
const STALL_TIMEOUT_MS = 10 * 60_000;
const STALL_CHECK_MS = 60_000;
/** How long no offline message must have arrived before the catch-up counts as done. */
const CATCH_UP_QUIET_MS = 5_000;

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
  /** Stop incoming traffic/reconnects for a supervised restart, without logging out. */
  signal?: AbortSignal;
  /** Tracks each complete accepted delivery, including later messages in its batch. */
  onDelivery?: (task: Promise<void>) => void;
  /** Finish app-deferred captures while their socket still supports recovery. */
  beforeDisconnect?: () => Promise<void>;
  /** Request WhatsApp history sync on link (enables best-effort backfill). */
  syncFullHistory: boolean;
  logger: Logger;
  /** Called per notify/append message; delivery identifies its sequential batch. */
  onMessage: (sock: WASocket, m: WAMessage, delivery?: object) => Promise<void> | void;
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
   * Called once per connection, when Baileys has worked through what WhatsApp kept
   * while the daemon was offline. It does that strictly one item at a time, and one
   * of them can be a member's request to resend something, which waits for any send
   * to that group. So sending to a group before this can hold up photos.
   */
  onCaughtUp?: (sock: WASocket) => void;
  /** The login data could not be read or saved during a connection, which ends it. */
  onLoginFailure?: () => void;
  /** Terminal logout stops reconnects; release application waits for this link. */
  onLoggedOut?: (sock: WASocket) => void;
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
  opts.signal?.throwIfAborted();
  // Reset by a successful 'open' so a healthy link always reconnects promptly.
  let reconnectAttempt = opts.reconnectAttempt ?? 0;

  // Login data is for this user only. The daemon has already done this; the
  // pairing and group listing scripts have not.
  process.umask(0o077);

  // Keep Baileys' own logging quiet; our app logger handles the useful events.
  const waLogger = createWaLogger();

  // Use the current WhatsApp-web protocol version; a stale one is rejected (405).
  const { version } = await fetchLatestBaileysVersion();
  opts.logger.info({ waVersion: version.join('.') }, 'using WhatsApp web version');

  // WhatsApp keeps new messages while disconnected. The attempts add up even if the
  // connection had opened, so that lasting trouble cannot become a storm.
  opts.signal?.throwIfAborted();
  const { state, saveCreds } = await openLogin(opts.authDir, opts.logger, () => {
    reconnectAttempt = opts.reconnectAttempt ?? 0;
    queueMicrotask(() => void sock.end(new Error('login data unusable')));
    opts.onLoginFailure?.();
  });
  opts.signal?.throwIfAborted();
  const sock = makeWASocket({
    version,
    auth: state,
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

  sock.ev.on('creds.update', saveCreds);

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

  // WhatsApp says when it has sent everything, but Baileys can still be working
  // through it then, and does not say when it is done. Each message it finishes
  // arrives here as 'append', so wait until none has for a while.
  let quietTimer: NodeJS.Timeout | undefined;
  const waitForQuiet = (): void => {
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      quietTimer = undefined;
      opts.onCaughtUp?.(sock);
    }, CATCH_UP_QUIET_MS);
    quietTimer.unref();
  };

  sock.ev.on('connection.update', (update) => {
    const { connection, qr, lastDisconnect, receivedPendingNotifications } = update;

    if (receivedPendingNotifications) waitForQuiet();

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
      clearTimeout(quietTimer);
      quietTimer = undefined;
      opts.signal?.removeEventListener('abort', stop);
      // While catching up after being offline, Baileys holds messages back that
      // it has already confirmed to WhatsApp, and drops them after this event.
      // They would not be sent again.
      sock.ev.flush();
      const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
        ?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      opts.logger.warn({ statusCode, loggedOut }, 'WhatsApp connection closed');

      if (loggedOut) {
        try { opts.onLoggedOut?.(sock); } catch (err) {
          opts.logger.error(err, 'onLoggedOut handler failed');
        }
        opts.logger.error(
          { authDir: opts.authDir },
          'Logged out by WhatsApp. Stop the daemon, delete auth.db, auth.db-wal and auth.db-shm in the auth dir, and pair again.',
        );
        return;
      }
      if (opts.signal?.aborted) return;
      // Transient disconnect: recreate the socket (listeners re-register).
      scheduleReconnect(opts, reconnectAttempt, statusCode);
    }
  });

  const onUpsert = async ({ messages, type }: BaileysEventMap['messages.upsert']): Promise<void> => {
    // 'notify' = fresh live messages. 'append' = messages delivered on
    // (re)connect / buffer flush — offline-queued and recent items that the
    // timing-out initial history sync never delivers. Process both so a missed
    // window self-heals; dedup (by key, pre-download) skips already-synced ones.
    if (type !== 'notify' && type !== 'append') return;
    if (type === 'append' && quietTimer) waitForQuiet();
    const delivery = {};
    for (const m of messages) {
      try {
        await opts.onMessage(sock, m, delivery);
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
  const deliveries = new Set<Promise<void>>();
  const trackDelivery = (task: Promise<void>): void => {
    deliveries.add(task);
    void task.then(() => deliveries.delete(task), () => deliveries.delete(task));
    opts.onDelivery?.(task);
  };
  const deliver = (events: Partial<BaileysEventMap>): void => {
    if (events['messages.upsert']) trackDelivery(onUpsert(events['messages.upsert']));
    if (events['messaging-history.set']) trackDelivery(onHistory(events['messaging-history.set']));
  };
  sock.ev.process(deliver);
  // Baileys removes all listeners when a connection ends, but can still be handing
  // over a message: it confirms one first and waits for that to be sent.
  const { destroy } = sock.ev;
  sock.ev.destroy = () => {
    destroy();
    sock.ev.process(deliver);
  };

  function stop(): void {
    watchdog.stop(); clearTimeout(quietTimer);
    sock.ev.flush();
    // A flushed photo may still need this socket for phone recovery. Signal
    // abort prevents reconnects, but does not revoke accepted deliveries.
    void (async () => {
      while (deliveries.size) await Promise.allSettled([...deliveries]);
      await opts.beforeDisconnect?.();
      sock.end(new Error('supervised restart'));
    })().catch((err) => opts.logger.error(err, 'supervised socket shutdown failed'));
  }
  if (opts.signal?.aborted) stop();
  else opts.signal?.addEventListener('abort', stop, { once: true });

  return sock;
}

/**
 * Connect again, after a delay that grows with the number of `failures` in a row
 * so that a persistent rejection cannot become a storm. If that fails before
 * there is a socket, as when the login data cannot be read, no close event would
 * follow, so it schedules the next attempt itself. Uploads go on meanwhile, and
 * the health check reports the missing link.
 */
function scheduleReconnect(opts: WaClientOptions, failures: number, statusCode?: number): void {
  if (opts.signal?.aborted) return;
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
    if (opts.signal?.aborted) return;
    startWaClient({ ...opts, reconnectAttempt: attempt }).catch((err) => {
      opts.logger.error(err, 'reconnect failed');
      scheduleReconnect(opts, attempt);
    });
  }, delayMs);
}
