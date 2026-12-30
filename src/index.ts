import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import {
  getAlertSettings,
  getDedupDb,
  getDrainSettings,
  getHealthFile,
  getHealthMonitorSettings,
  getOutboxDir,
  getWaAuthDir,
  loadConfig,
  loadImmichEnv,
  outboxGuards,
} from './config.ts';
import { logger } from './logger.ts';
import { ImmichClient } from './immich/client.ts';
import { loadRoutingConfig } from './routing.ts';
import { TargetRegistry } from './immich/targetRegistry.ts';
import { openDb } from './sync/db.ts';
import { DedupStore } from './sync/dedupStore.ts';
import { OutboxStore } from './sync/outboxStore.ts';
import { createIngest } from './sync/ingest.ts';
import { startDrain } from './sync/drain.ts';
import { startReactions } from './sync/reactions.ts';
import { ensureOutboxDirWritable, sweepOrphans } from './sync/staging.ts';
import { OldestAnchors, startBackfill } from './sync/backfill.ts';
import { handleBackfillMessage, isBackfillArchive } from './sync/backfillIngest.ts';
import { watchWhitelist } from './wa/whitelistWatch.ts';
import { startWaClient } from './wa/client.ts';
import { requestMediaReupload } from './wa/mediaReupload.ts';
import type { MediaRequester } from './wa/downloadMedia.ts';
import { warnIfExposed } from './util/access.ts';
import { createGate } from './util/gate.ts';
import { AlertStore } from './alert/alertStore.ts';
import { createAlerter } from './alert/alerter.ts';
import { startHealthMonitor } from './health/monitor.ts';
import { describeGap, detectGaps, lastCapturedByGroup } from './sync/gapDetect.ts';
import { adminSettings, startAdminServer } from './admin/server.ts';
import { AdminError, AdminStore } from './admin/store.ts';
import { existsSync } from 'node:fs';

/** WhatsApp message timestamp (seconds), tolerant of number | Long | undefined. */
function tsSecOf(m: WAMessage): number {
  const raw = m.messageTimestamp;
  return typeof raw === 'number' ? raw : Number(raw ?? 0);
}

async function main(): Promise<void> {
  // Before any file is created: they hold login data, group IDs and photos.
  process.umask(0o077);

  const admin = adminSettings();
  const adminStore = admin ? new AdminStore(admin.path, loadImmichEnv(false).immichUrl) : undefined;
  if (adminStore && admin) {
    let legacy;
    if (!existsSync(admin.path) && process.env.IMMICH_API_KEY?.trim()) {
      const old = loadConfig();
      legacy = { apiKey: loadImmichEnv().immichApiKey, groups: old.whitelist,
        album: old.albumMode === 'none' ? '' : old.albumMode === 'single' ? old.singleAlbumName : undefined,
        backfillGroup: old.backfillGroupJid };
    }
    adminStore.initialize(legacy);
  }

  const adminActiveRevision = adminStore?.read().revision;
  const routing = loadRoutingConfig();
  for (const [targetId, reason] of routing?.unavailableTargets ?? []) {
    logger.warn({ targetId, reason }, 'Target unavailable; capture continues and uploads remain queued');
  }
  const config = loadConfig(routing ? [...routing.routes.keys()] : undefined);
  if (routing) config.backfillGroupJid = undefined; // ZIP authorization comes from each exact route.
  const { immichUrl, immichApiKey } = loadImmichEnv(!routing);

  logger.info(
    {
      whitelist: config.whitelist,
      backfill: config.backfill,
      albumMode: config.albumMode,
      backfillGroup: config.backfillGroupJid ?? '(off)',
    },
    'wa-immich-sync starting',
  );
  if (process.env.BACKFILL_GROUP_NAME && !config.backfillGroupJid) {
    logger.warn('BACKFILL_GROUP_NAME is no longer used; zip backfill is off until BACKFILL_GROUP_JID is set');
  }

  // No Immich readiness gate: ingest stages media to disk regardless of
  // whether Immich is reachable, and drain retries with backoff until it
  // answers. Blocking startup on `immich.ping()` used to abort the whole
  // process after ~20 minutes of Immich downtime — a crash mode that only
  // existed because an in-flight message had nowhere safe to go. With the
  // outbox it does, so WhatsApp connects immediately regardless of Immich.
  const outboxDir = getOutboxDir();
  const dedupDb = getDedupDb();
  // The startup sweep below deletes every regular file it doesn't recognise
  // from outboxDir. If OUTBOX_DIR is ever misconfigured to overlap the dedup
  // db file or the WhatsApp auth dir — a one-character `.env` edit, e.g.
  // OUTBOX_DIR=./data — that sweep deletes synced.db or auth.db instead of
  // orphaned staged media. Refuse to start rather than risk it. Guarded with
  // the dedup db's own file path, not its parent directory: the shipped
  // defaults (OUTBOX_DIR=./data/outbox, DEDUP_DB=./data/synced.db,
  // WA_AUTH_DIR=./data/auth) are siblings under ./data by design, and
  // guarding on dirname(dedupDb) would flag that entirely safe default as an
  // overlap. The guard list itself lives in outboxGuards() (src/config.ts) so
  // this daemon and scripts/import-export.ts — the other caller of
  // ensureOutboxDirWritable — cannot drift apart and silently drop the check.
  await ensureOutboxDirWritable(outboxDir, outboxGuards(routing?.files));

  const db = openDb(dedupDb);
  warnIfExposed(logger, outboxDir, dedupDb);
  // DedupStore must be constructed before OutboxStore on this shared
  // connection: OutboxStore.markSyncedAndRemove writes to the `synced` table
  // that DedupStore's constructor creates.
  const dedup = new DedupStore(db);
  const outbox = new OutboxStore(db);
  if (routing) outbox.enableRoutedPolicy();
  // The original default owner survives config rollback; so must its owned-
  // album checks and redirect refusal. Other target IDs stay unavailable.
  let registry = routing ? new TargetRegistry(immichUrl, routing) : undefined;
  const legacyImmich = routing ? undefined : new ImmichClient({ baseUrl: immichUrl, apiKey: immichApiKey });
  const getImmich = (targetId: string): ImmichClient => {
    // A routed CLI can enable policy while an env-only daemon is running.
    // Its marker commits before its rows, so read it before each attempt.
    if (!registry && outbox.routedPolicyRequired) registry = new TargetRegistry(immichUrl, {
      files: [], routes: new Map(), targets: new Map([['default', immichApiKey]]),
    });
    if (registry) return registry.get(targetId);
    if (targetId === 'default' && legacyImmich) return legacyImmich;
    throw new Error('Queued target is not configured; upload retained');
  };
  const alertStore = new AlertStore(db);

  // A crash between staging a file and inserting its row leaves an orphan.
  const swept = await sweepOrphans(outboxDir, outbox.allFilePaths());
  if (swept > 0) logger.info({ swept }, 'outbox: removed orphaned staged files');

  // The socket is replaced on every reconnect, so the alerter reads it through
  // a getter rather than capturing one instance.
  let currentSock: WASocket | null = null;
  let adminGroups: { jid: string; name: string }[] = [];
  // Last WhatsApp activity, in-memory. The monitor copies it into the
  // heartbeat file once per tick; stamping the file per message would mean an
  // fsync-adjacent write on every photo for no extra signal.
  let lastWaActivityAt: number | null = null;
  const noteWaActivity = (): void => {
    lastWaActivityAt = Date.now();
  };

  const alertSettings = getAlertSettings();
  const alerter = createAlerter({
    store: alertStore,
    getSock: () => currentSock,
    targetJid: alertSettings.targetJid,
    cooldownMs: alertSettings.cooldownMs,
    logger,
  });

  const reactor = startReactions(
    dedupDb,
    { captured: config.reactionEmoji, stored: config.storedReactionEmoji },
    logger,
    routing ? (jid) => routing.routes.get(jid)?.target : undefined,
  );

  const ingest = createIngest({
    config,
    routes: routing?.routes,
    dedup,
    outbox,
    outboxDir,
    logger,
    extractDeps: { logger },
    trackReaction: reactor?.track,
    onCaptureFailed: ({ messageId, groupJid, error }) => {
      // Fire-and-forget: ingest is on the message hot path and must not wait
      // on a WhatsApp round-trip. raise() never throws, but .catch anyway —
      // an unhandled rejection here would kill the process under
      // `restart: always`.
      void alerter
        .raise(
          'capture-failed',
          `wa-immich-sync: could not capture media from ${groupJid} (${messageId}). ` +
            `This one is NOT queued and will not retry. Error: ${error}`,
        )
        .catch((err) => logger.warn({ err: (err as Error).message }, 'capture-failed alert threw'));
    },
  });
  const drainSettings = getDrainSettings();
  const excludedTargets = [...(routing?.disabledTargets ?? [])];
  const drain = startDrain({
    excludedTargets,
    getImmich,
    outbox,
    logger,
    ...drainSettings,
    onSynced: reactor?.stored,
  });
  logger.info({ ...drainSettings, outboxDir, pending: outbox.depth() }, 'drain started');
  // Run a first pass immediately instead of waiting out the full
  // DRAIN_INTERVAL_MS (30s default): otherwise a backlog built up while the
  // process was down sits idle after every boot for no reason. tick()'s
  // re-entrancy guard makes an overlapping call from the timer loop safe,
  // but its returned promise CAN reject (synchronous better-sqlite3 calls
  // sit outside its own try/catch) — left uncaught, that becomes an
  // unhandled rejection that kills the process, and with `restart: always`
  // in docker-compose.yml, a crash loop that also drops the WhatsApp socket.
  void drain.tick().catch((err) => {
    logger.error({ err: (err as Error).message }, 'drain: initial tick failed');
  });

  const healthMonitorSettings = getHealthMonitorSettings();
  const healthFile = getHealthFile();
  const healthMonitor = startHealthMonitor({
    excludedTargets,
    outbox,
    alerter,
    heartbeatPath: healthFile,
    waActivity: () => lastWaActivityAt,
    thresholds: {
      outboxDepth: alertSettings.outboxDepth,
      outboxAgeMs: alertSettings.outboxAgeMs,
    },
    intervalMs: healthMonitorSettings.intervalMs,
    logger,
  });
  logger.info(
    { ...healthMonitorSettings, healthFile, outboxDepth: alertSettings.outboxDepth, outboxAgeMs: alertSettings.outboxAgeMs },
    'health monitor started',
  );
  // Stamp the heartbeat immediately: the Dockerfile's start-period covers the
  // boot window, but a first tick a full interval later leaves the file absent
  // (and therefore "unhealthy") for no reason.
  void healthMonitor.tick().catch((err) => {
    logger.warn({ err: (err as Error).message }, 'health: initial tick failed');
  });

  // Backfill cursor: oldest seen message per whitelisted group, fed by both
  // history and live messages, paged backwards via fetchMessageHistory. The
  // whitelist jids are filled in once group names/jids are resolved on connect.
  const whitelistJids = new Set<string>();
  const anchors = new OldestAnchors();
  const noteAnchor = (m: WAMessage) => {
    const jid = m.key?.remoteJid ?? '';
    if (whitelistJids.has(jid)) anchors.note(jid, m.key, tsSecOf(m));
  };
  let backfill: { stop: () => void } | null = null;

  let backfillDefaultAlbum = config.singleAlbumName ?? 'WhatsApp Backfill';
  let backfillAlbumKnown = false;
  let resolveFirstBackfillAlbum!: (album: string) => void;
  const firstBackfillAlbum = new Promise<string>((resolve) => { resolveFirstBackfillAlbum = resolve; });

  // WhatsApp can deliver the initial history batch ~200ms after connect —
  // before groupFetchAllParticipating() resolves the whitelist. Processing
  // against an empty whitelist drops real messages as "not whitelisted"
  // (photos queued while the host was off land exactly in that batch). Hold
  // live-media capture until the first whitelist resolution succeeds, even if
  // that takes another connection: WhatsApp does not send them again.
  //
  // The same on later connections, for groups not on the list yet: one may have been
  // joined or renamed while offline. Those already on it need not wait.
  let whitelistGate = createGate();
  const terminalConnection = new AbortController();
  const groupsKnown = new WeakSet<WASocket>();
  const groupsReady = (jid?: string): boolean =>
    !!(currentSock?.ws.isOpen && groupsKnown.has(currentSock)) || !!(jid && whitelistJids.has(jid));
  const waitForGroups = async (jid?: string): Promise<void> => {
    // Logout cancels unresolved lookups, not capture already authorized by one.
    while (!groupsReady(jid)) {
      await whitelistGate.wait(terminalConnection.signal);
    }
  };

  // Messages held back by a connection that was lost are handled after that, and one
  // can take a while. So this uses the current connection, or waits for the next one.
  let connectionGate = createGate();
  const waitForSocket = async (recoverySignal?: AbortSignal): Promise<WASocket> => {
    const signal = recoverySignal ? AbortSignal.any([recoverySignal, terminalConnection.signal]) : terminalConnection.signal;
    signal.throwIfAborted();
    while (!currentSock?.ws.isOpen) await connectionGate.wait(signal);
    signal.throwIfAborted();
    return currentSock;
  };
  const mediaRequests = (allowed: (jid: string) => boolean): MediaRequester & Pick<WASocket, 'sendMessage'> => ({
    updateMediaMessage: async (m, signal, assertActive) => {
      for (;;) {
        const sock = await waitForSocket(signal);
        assertActive();
        const jid = m.key.remoteJid ?? '';
        if (!allowed(jid)) {
          throw new Error('media recovery group is no longer whitelisted');
        }
        try {
          return await requestMediaReupload(sock, m, signal, assertActive);
        } catch (err) {
          assertActive();
          // A phone's terminal answer remains final for a ZIP. A lost socket
          // only interrupts the request: resume within the same recovery budget.
          if (sock === currentSock && sock.ws.isOpen) throw err;
        }
      }
    },
    sendMessage: async (...args) => (await waitForSocket()).sendMessage(...args),
  });
  const requests = mediaRequests((jid) => whitelistJids.has(jid));
  const zipRequests = mediaRequests((jid) => routing
    ? routing.routes.get(jid)?.backfill === true
    : jid === config.backfillGroupJid);
  const backgroundTasks = new Set<Promise<unknown>>();
  function track<T>(task: Promise<T>): Promise<T> {
    backgroundTasks.add(task);
    void task.then(() => backgroundTasks.delete(task), () => backgroundTasks.delete(task));
    return task;
  }
  function background(task: Promise<unknown>, label: string): Promise<void> {
    const handled = task.then(() => {}).catch((err) => {
      logger.warn({ err: (err as Error).message }, label);
    }).finally(() => backgroundTasks.delete(handled));
    return track(handled);
  }
  let zipImportTail: Promise<void> = Promise.resolve();
  function serializeZipImport<T>(work: () => Promise<T>): Promise<T> {
    const task = zipImportTail.then(work);
    zipImportTail = task.then(() => {}, () => {});
    return task;
  }
  const captureMedia = (m: WAMessage) => track((async () => {
    noteAnchor(m);
    const outcome = await ingest.ingest(requests, m);
    if (outcome === 'queued') logger.info({ jid: m.key?.remoteJid }, 'live queued');
    return outcome;
  })());
  // Retain unknown-group messages without holding ready messages behind them.
  // Keep each delivery's deferred captures sequential without coupling separate
  // upserts or history events when the first lookup releases them together.
  const deferredMediaTails = new WeakMap<object, Promise<void>>();
  const captureDeferred = async (m: WAMessage, delivery: object): Promise<void> => {
    const jid = m.key?.remoteJid ?? '';
    for (;;) {
      // Lookup waits are independent. Only ready captures join the delivery's
      // chain, so an unresolved group cannot block one already authorized.
      await waitForGroups(jid);
      const previous = deferredMediaTails.get(delivery) ?? Promise.resolve();
      const task = previous.then(async () => {
        // A reconnect during the earlier capture can invalidate readiness.
        // Release this turn before waiting for another lookup.
        if (!groupsReady(jid)) return false;
        await captureMedia(m);
        return true;
      });
      deferredMediaTails.set(delivery, task.then(() => {}, () => {}));
      if (await task) return;
    }
  };
  const captureWhenReady = (m: WAMessage, delivery: object) => {
    if (groupsReady(m.key?.remoteJid ?? '')) return captureMedia(m);
    background(captureDeferred(m, delivery), 'deferred media process threw');
    return Promise.resolve('deferred' as const);
  };

  /** Everything that works from a list of the whitelisted groups, once that is known. */
  function watchGroups(sock: WASocket): void {
    // Gap detection. Reports only — Phase 3 adds the catch-up traversal that
    // recovers the window. Before the early return below, so it still runs with
    // BACKFILL=false.
    try {
      const gaps = detectGaps({
        lastKnown: lastCapturedByGroup(db),
        groupJids: [...whitelistJids],
        now: Date.now(),
        thresholdMs: alertSettings.gapThresholdMs,
      });
      for (const gap of gaps) {
        logger.warn({ ...gap }, 'gap detected');
        // void + .catch, not await: raise() can hang on a half-open
        // WhatsApp socket, and awaiting it here would stall onReady for
        // this connection generation — backfill anchor seeding and pump
        // start below would never run. Keyed per group so one quiet group
        // cannot cool down the alert for every other group.
        void alerter
          .raise(
            `gap:${gap.groupJid}`,
            `wa-immich-sync: ${describeGap(gap)}. If the daemon was down, that window ` +
              'is not recovered automatically — re-import a chat export to fill it.',
          )
          .catch((err) => logger.warn({ err: (err as Error).message }, 'gap alert threw'));
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'gap detection failed');
    }

    if (!config.backfill) return;

    // Seed the backfill cursor from the dedup DB. WhatsApp's on-connect
    // history sync times out in some links (no messaging-history.set ever
    // fires), leaving anchors empty so the pump never pages. Seeding from the
    // newest known message lets on-demand fetchMessageHistory page backward
    // and recover gaps without re-pairing.
    for (const seed of dedup.newestByGroup()) {
      if (!whitelistJids.has(seed.group_jid)) continue;
      anchors.note(
        seed.group_jid,
        { remoteJid: seed.group_jid, id: seed.raw_id, fromMe: false },
        Math.floor(seed.created_at / 1000),
      );
      logger.info({ jid: seed.group_jid, anchor: seed.raw_id }, 'backfill: seeded from dedup db');
    }

    // Restart the pump on each (re)connect with the live socket; anchors persist.
    backfill?.stop();
    backfill = startBackfill({ sock, groupJids: [...whitelistJids], anchors, logger });
    logger.info({ groups: whitelistJids.size }, 'backfill: pump started');
  }

  const waShutdown = new AbortController();
  const initialSock = await startWaClient({
    signal: waShutdown.signal,
    onDelivery: (task) => { track(task); },
    beforeDisconnect: async () => {
      while (backgroundTasks.size) await Promise.allSettled([...backgroundTasks]);
    },
    authDir: getWaAuthDir(),
    syncFullHistory: config.backfill,
    logger,
    // Stamps `wa` from the raw frame stream (keepalives included), so the
    // healthcheck tracks link liveness rather than chat traffic. onMessage
    // and onReady below still stamp it too — harmless, and it means a fresh
    // message or connection-open counts immediately rather than waiting for
    // the next keepalive.
    onFrame: noteWaActivity,
    updateOutgoing: reactor?.updateOutgoing,
    onLoginFailure: reactor?.pause,
    onLoggedOut: (sock) => {
      // A late close from an older socket cannot terminate its open successor.
      if (currentSock?.ws.isOpen && currentSock !== sock) return;
      terminalConnection.abort(new Error('WhatsApp logged out; pair again'));
      if (!backfillAlbumKnown) {
        backfillAlbumKnown = true;
        resolveFirstBackfillAlbum(backfillDefaultAlbum);
        logger.warn({ album: backfillDefaultAlbum }, 'backfill: using fallback album after logout before first lookup');
      }
    },
    onCaughtUp: reactor?.caughtUp,
    onMessage: async (sock, m, delivery = m) => {
      noteWaActivity();
      const jid = m.key?.remoteJid ?? '';

      // Zip archives dropped in the dedicated backfill group are imported, not
      // treated as normal media. Exact jid only: a group's subject is chosen by
      // whoever created it, so it must never authorize a download.
      const zipRoute = routing?.routes.get(jid);
      const acceptsZip = routing ? zipRoute?.backfill === true : config.backfillGroupJid && jid === config.backfillGroupJid;
      if (acceptsZip && isBackfillArchive(m)) {
        const admittedAlbum = routing ? Promise.resolve(zipRoute?.album ?? config.singleAlbumName ?? 'WhatsApp Backfill')
          : backfillAlbumKnown ? Promise.resolve(backfillDefaultAlbum) : firstBackfillAlbum;
        background(handleBackfillMessage(zipRequests, m, {
          captures: outbox,
          enforceZipCutover: !!routing,
          outbox,
          dedup,
          outboxDir,
          logger,
          targetId: zipRoute?.target,
          defaultAlbum: routing ? zipRoute?.album ?? config.singleAlbumName ?? 'WhatsApp Backfill' : backfillDefaultAlbum,
          resolveDefaultAlbum: routing || backfillAlbumKnown ? undefined : () => admittedAlbum,
          serializeImport: serializeZipImport,
        }), 'backfill task failed');
        return;
      }

      try {
        await captureWhenReady(m, delivery);
      } catch (err) {
        logger.warn({ err: (err as Error).message }, 'live process threw');
      }
    },
    onHistory: config.backfill
      ? async (sock, messages) => {
          const batchTally: Record<string, number> = {};
          for (const m of messages) {
            try {
              const o = await captureWhenReady(m, messages);
              batchTally[o] = (batchTally[o] ?? 0) + 1;
            } catch (err) {
              batchTally.throw = (batchTally.throw ?? 0) + 1;
              logger.warn({ err: (err as Error).message }, 'history process threw');
            }
          }
          logger.info({ count: messages.length, batchTally }, 'history batch processed');
        }
      : undefined,
    onReady: async (sock) => {
      currentSock = sock;
      connectionGate.open();
      connectionGate = createGate();
      noteWaActivity();
      logger.info('ready — resolving groups');

      await watchWhitelist({
        sock,
        entries: config.whitelist,
        logger,
        onResolved: (resolved, groups) => {
          // A newer connection took over in the meantime, and looks them up itself.
          if (currentSock !== sock || terminalConnection.signal.aborted) return;
          adminGroups = groups.map((g) => ({ jid: g.id, name: g.subject }));
          ingest.setGroups(resolved);
          whitelistJids.clear();
          for (const g of resolved) whitelistJids.add(g.jid);
          if (resolved[0]) backfillDefaultAlbum = resolved[0].name;
          if (!backfillAlbumKnown) {
            backfillAlbumKnown = true;
            resolveFirstBackfillAlbum(backfillDefaultAlbum);
          }
          logger.info(
            { count: resolved.length, groups: resolved.map((g) => g.name) },
            'whitelist resolved',
          );
          // Only here, so a failed lookup never reuses an older whitelist to post.
          reactor?.connect(sock, whitelistJids);
          groupsKnown.add(sock);
          whitelistGate.open();
          whitelistGate = createGate(); // for the next connection

          // Dedicated backfill group.
          if (config.backfillGroupJid && !groups.some((g) => g.id === config.backfillGroupJid)) {
            logger.warn({ jid: config.backfillGroupJid }, 'backfill group not among joined groups');
          }
          watchGroups(sock);
        },
        // Capture keeps its groups until the next connection, as before: a
        // rename should stop us posting at once, but not cost anyone a photo.
        onRenamed: (resolved) => reactor?.setGroups(sock, resolved.map((g) => g.jid)),
      });
    },
    onReconnectScheduled: ({ attempt, delayMs, statusCode }) => {
      if (attempt < alertSettings.reconnectFailures) return;
      void alerter
        .raise(
          'reconnect-failures',
          `wa-immich-sync: WhatsApp has failed to reconnect ${attempt} times in a row ` +
            `(status ${statusCode ?? 'unknown'}, next try in ${Math.round(delayMs / 1000)}s). ` +
            'Media sent during this window may not be recoverable.',
        )
        .catch((err) => logger.warn({ err: (err as Error).message }, 'reconnect alert threw'));
    },
  });

  // How long a graceful shutdown is given before it's forced. drain.stop()
  // waits for all active account workers; legacy clients have no per-request
  // timeout, so an unbounded wait here has no upper
  // bound either. docker-compose.yml sets stop_grace_period well above this
  // so Docker's SIGKILL budget is never the tighter constraint.
  const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 8_000;

  // Signal counter, not a boolean re-entrancy guard: a boolean would make a
  // SECOND SIGTERM/SIGINT arriving mid-shutdown a silent no-op, leaving the
  // operator with no escape hatch while drain.stop() waits out a slow
  // upload — Ctrl-C stops working, and `docker compose restart` just waits
  // out its grace period and SIGKILLs (exit 137, not 0). The first signal
  // still shuts down gracefully; only the second forces an immediate exit.
  let shutdownSignals = 0;
  let adminServer: Awaited<ReturnType<typeof startAdminServer>> | undefined;
  const prepareApply = (): void => {
    // Flushing can admit acknowledged messages. Leave their socket and lookup
    // gates usable and let the operator retry once those captures finish.
    (currentSock ?? initialSock)?.ev.flush();
    if (backgroundTasks.size) throw new AdminError(409, 'Photos or imports are still being captured. Retry Apply after they finish.');
  };
  const shutdown = async (adminApply = false): Promise<void> => {
    if (adminApply) prepareApply();
    shutdownSignals += 1;
    if (shutdownSignals > 1) {
      logger.warn('second shutdown signal received — exiting immediately');
      process.exit(130);
      return;
    }
    logger.info('shutting down');
    backfill?.stop();
    waShutdown.abort(); // Flush accepted batches; client keeps their socket until they finish.
    // Recovery and initial group lookup remain available to accepted captures.
    if (adminApply) while (backgroundTasks.size) await Promise.allSettled([...backgroundTasks]);
    terminalConnection.abort(new Error('daemon stopping'));
    if (!backfillAlbumKnown) {
      backfillAlbumKnown = true;
      resolveFirstBackfillAlbum(backfillDefaultAlbum);
    }
    adminServer?.close();
    adminServer?.closeIdleConnections();
    healthMonitor.stop();
    reactor?.stop();

    // Bound uploads and deferred capture/import work so a slow operation cannot
    // hang shutdown forever. The timer itself must not keep the process alive.
    await new Promise<void>((resolveShutdown) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        resolveShutdown();
      };
      const timer = setTimeout(() => {
        logger.warn({ timeoutMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS }, 'pending work timed out; closing anyway');
        finish();
      }, GRACEFUL_SHUTDOWN_TIMEOUT_MS);
      timer.unref();
      void Promise.allSettled([drain.stop(), ...backgroundTasks]).then(() => {
        clearTimeout(timer);
        finish();
      });
    });

    if (adminApply) while (backgroundTasks.size) await Promise.allSettled([...backgroundTasks]);

    // Must not let a throwing close() skip process.exit(0): an uncaught
    // rejection here would escape `void shutdown()` and, on Node 22, turn a
    // clean shutdown into a non-zero exit — the exact outcome this handler
    // exists to prevent. This also covers the timeout path above, where
    // close() may now run underneath a write drain.stop() never finished
    // waiting for. docker-compose.yml sets `init: true` so this handler gets
    // to run at all when SIGTERM arrives.
    try {
      reactor?.close();
      dedup.close();
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'closing the database failed during shutdown');
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  if (admin && adminStore) {
    adminServer = await startAdminServer({ settings: admin, store: adminStore,
      activeRevision: adminActiveRevision,
      groups: () => ({ connected: !!currentSock?.ws.isOpen, groupsReady: !!(currentSock?.ws.isOpen && groupsKnown.has(currentSock)), groups: adminGroups }),
      refreshGroups: async () => {
        const sock = currentSock;
        if (!sock?.ws.isOpen) throw new AdminError(503, 'WhatsApp is disconnected. Try again after it reconnects.');
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const groups = await Promise.race([
            sock.groupFetchAllParticipating(),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 10_000); }),
          ]);
          if (currentSock !== sock || !sock.ws.isOpen) throw new Error('connection changed');
          adminGroups = Object.values(groups).map((g) => ({ jid: g.id, name: g.subject }));
        } catch { throw new AdminError(503, 'Could not refresh WhatsApp groups. Try again when the connection is ready.'); }
        finally { clearTimeout(timer); }
      },
      beforeApply: prepareApply,
      restart: () => shutdown(true),
    });
    logger.info({ host: admin.host, port: admin.port }, 'admin UI listening');
  }
}

main().catch((err) => {
  logger.error(err, 'fatal');
  process.exit(1);
});
