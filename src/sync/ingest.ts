import { rm } from 'node:fs/promises';
import type { WAMessage, WAMessageKey } from '@whiskeysockets/baileys';
import type { MediaRequester } from '../wa/downloadMedia.ts';
import type { AppConfig, GroupConfig } from '../types.ts';
import { withRetry } from '../util/retry.ts';
import { extractMedia, type ExtractDeps } from '../wa/mediaExtractor.ts';
import type { DedupStore } from './dedupStore.ts';
import type { OutboxStore } from './outboxStore.ts';
import * as staging from './staging.ts';
import { stageIdentity } from './targetSchema.ts';
import type { AccountRoute } from '../routing.ts';

type IngestLogger = {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
  debug?: (...a: unknown[]) => void;
};

export interface IngestDeps {
  config: AppConfig;
  routes?: ReadonlyMap<string, AccountRoute>;
  dedup: Pick<DedupStore, 'hasAnyTarget'>;
  outbox: Pick<OutboxStore, 'has' | 'hasAnyTarget' | 'enqueue' | 'getCapture' | 'claimCapture' | 'acceptsLiveCapture'>;
  /** Directory staged media is written to. */
  outboxDir: string;
  logger: IngestLogger;
  /** Injectable extractor for tests. */
  extract?: typeof extractMedia;
  extractDeps?: ExtractDeps;
  /**
   * Extra attempts for the staging write. ENOSPC, EACCES on a not-yet-ready
   * bind mount, and EBUSY are all commonly transient; a single attempt turned
   * every one of them into permanent media loss. Defaults to 3.
   */
  stageRetries?: number;
  /**
   * Called when a message could not be captured at all — the bytes were
   * downloaded but never reached disk or the queue, so nothing will retry and
   * nothing will re-deliver it. This is the one loss the outbox cannot absorb,
   * so it must be reported rather than logged and forgotten. Passed as a
   * callback so ingest keeps knowing nothing about WhatsApp alerting.
   */
  onCaptureFailed?: (info: { messageId: string; groupJid: string; error: string }) => void;
  /**
   * Remember a queued message so its progress can be shown as a reaction. Runs
   * after the media row is committed: sharing its transaction would let a full
   * disk (SQLITE_FULL rolls everything back) lose the media over a reaction.
   */
  trackReaction?: (messageId: string, key: WAMessageKey, targetId?: string) => void;
}

export type IngestOutcome =
  | 'skipped-not-whitelisted'
  | 'skipped-no-media'
  | 'skipped-dedup'
  | 'skipped-cutover'
  | 'queued'
  | 'error';

type IngestSock = MediaRequester;

/**
 * Capture a WhatsApp message: whitelist, dedup, extract, write bytes to disk,
 * queue it. Deliberately knows nothing about Immich — once this returns
 * 'queued', the media survives an Immich outage, a crash, and a restart.
 */
export function createIngest(deps: IngestDeps) {
  let whitelist = new Map<string, GroupConfig>();
  const extract = deps.extract ?? extractMedia;
  const downloads = new Set<{ jid: string; controller: AbortController }>();

  function setGroups(groups: GroupConfig[]): void {
    whitelist = new Map(groups.map((g) => [g.jid, g]));
    for (const active of downloads) {
      if (!whitelist.has(active.jid)) active.controller.abort(new Error('media group is no longer whitelisted'));
    }
  }

  function albumNameFor(group: GroupConfig): string {
    switch (deps.config.albumMode) {
      case 'per-group':
        return group.name;
      case 'single':
        return deps.config.singleAlbumName ?? 'WhatsApp';
      case 'none':
        return '';
    }
  }

  /** True when this message is already recorded, synced or still queued. */
  function known(messageId: string): boolean {
    // Only live WhatsApp ingress is global. Explicit folder/ZIP imports retain
    // account-scoped content dedup so an operator can import for both owners.
    return deps.dedup.hasAnyTarget(messageId) || deps.outbox.hasAnyTarget(messageId);
  }

  async function ingestOne(sock: IngestSock, m: WAMessage): Promise<IngestOutcome> {
    const jid = m.key?.remoteJid ?? '';
    let group = whitelist.get(jid);
    if (!group || (deps.routes && !deps.routes.has(jid))) return 'skipped-not-whitelisted';
    const route = deps.routes?.get(jid);
    const targetId = route?.target ?? 'default';

    // Dedup BEFORE downloading. History/append batches replay already-handled
    // messages; downloading them first wastes bandwidth and hammers WhatsApp.
    const rawId = m.key?.id ?? '';
    const previous = rawId ? deps.outbox.getCapture(`${jid}:${rawId}`) : undefined;
    if (rawId && (known(`${jid}:${rawId}`) || (previous && previous.targetId !== targetId))) {
      deps.logger.debug?.({ messageId: `${jid}:${rawId}` }, 'dedup skip (pre-download)');
      return 'skipped-dedup';
    }
    if (deps.routes && !deps.outbox.acceptsLiveCapture(`${jid}:${rawId}`, Number(m.messageTimestamp ?? 0), targetId)) {
      deps.logger.warn({ messageId: `${jid}:${rawId}`, targetId }, 'unrecognized pre-upgrade media skipped for new account; resend as a fresh message for this account');
      return 'skipped-cutover';
    }

    const active = { jid, controller: new AbortController() };
    downloads.add(active);
    let item;
    try {
      const external = deps.extractDeps?.signal;
      item = await extract(sock, m, deps.config, group.name, {
        ...deps.extractDeps,
        signal: external ? AbortSignal.any([external, active.controller.signal]) : active.controller.signal,
      });
    } finally { downloads.delete(active); }
    if (!item) {
      // Surface WHAT was skipped — silent drops of unsupported media (e.g.
      // images sent as documents) are otherwise indistinguishable from text.
      deps.logger.info(
        {
          messageId: `${jid}:${rawId}`,
          group: group.name,
          contentKeys: Object.keys((m.message ?? {}) as Record<string, unknown>),
          messageTimestamp: Number(m.messageTimestamp ?? 0),
          stubType: m.messageStubType ?? null,
          hasMessage: m.message != null,
        },
        'skipped-no-media',
      );
      return 'skipped-no-media';
    }

    return serialize(item.messageId, async () => {
      // A replacement connection can exclude the group while bytes are in flight.
      // The latest completed lookup controls any new durable capture.
      group = whitelist.get(jid);
      if (!group) return 'skipped-not-whitelisted';

      // Re-check after the download: a concurrent upsert ('notify' then 'append'
      // carrying the same message) may have queued it while we awaited the bytes.
      if (known(item.messageId)) {
        deps.logger.debug?.({ messageId: item.messageId }, 'dedup skip');
        return 'skipped-dedup';
      }

      try {
        const destination = deps.outbox.claimCapture(item.messageId, targetId, route?.album ?? albumNameFor(group));
        if (destination.targetId !== targetId) return 'skipped-dedup';
        // Bytes to disk FIRST, row second. A crash between the two leaves an
        // orphan file (swept at startup), never a row without its media.
        //
        // Retried, unlike the enqueue below: a staging write fails on ENOSPC,
        // on a bind mount that is not ready yet, or on a transient EBUSY, and
        // all three clear on their own. Before this, a single failure returned
        // 'error' and the message was gone — no outbox row, so nothing retried
        // it, and nothing re-delivers it either (live upserts carry only new
        // traffic, and startBackfill pages away from it). The bytes are already
        // in memory here, so retrying costs no bandwidth.
        const filePath = await withRetry(() => staging.stageFile(deps.outboxDir, stageIdentity(item.messageId, targetId), item.buffer), {
          retries: deps.stageRetries ?? 3,
          baseDelayMs: 500,
          maxDelayMs: 5_000,
          onRetry: (err, attempt) =>
            deps.logger.warn(
              { messageId: item.messageId, attempt, err: (err as Error).message },
              'staging failed, retrying',
            ),
        });
        group = whitelist.get(jid);
        if (!group) {
          // Another delivery may already have committed this same staged path.
          if (!deps.outbox.has(item.messageId, targetId)) await rm(filePath, { force: true });
          return 'skipped-not-whitelisted';
        }
        try {
          deps.outbox.enqueue({
            ...(deps.routes ? { targetId } : {}),
            messageId: item.messageId,
            groupJid: item.groupJid,
            albumName: destination.albumName!,
            filePath,
            fileName: item.fileName,
            mimeType: item.mimeType,
            capturedAt: item.timestamp.getTime(),
            createdAt: Date.now(),
          });
        } catch (err) {
          // The row never landed, so nothing will ever reference these bytes.
          // Drop them now rather than leaving an orphan for the startup sweep —
          // this daemon is meant to run unattended for weeks. Not retried: an
          // enqueue failure is a schema or constraint fault, and repeating an
          // identical INSERT cannot change the outcome.
          await rm(filePath, { force: true }).catch(() => {});
          throw err;
        }
        deps.logger.info({ messageId: item.messageId, group: group.name, kind: item.kind }, 'queued');
      } catch (err) {
        // Pass the whole error so pino's serializer keeps the type and stack.
        deps.logger.error(
          { err, code: (err as NodeJS.ErrnoException).code },
          `ingest failed for ${item.messageId}`,
        );
        // Report it: this is the one loss path the outbox cannot absorb.
        try {
          deps.onCaptureFailed?.({
            ...(deps.routes ? { targetId } : {}),
            messageId: item.messageId,
            groupJid: item.groupJid,
            error: err instanceof Error ? err.message : String(err),
          });
        } catch (notifyErr) {
          // A broken notifier must not also swallow the outcome below.
          deps.logger.warn(
            { err: notifyErr instanceof Error ? notifyErr.message : String(notifyErr) },
            'onCaptureFailed threw',
          );
        }
        return 'error';
      }

      try {
        if (deps.routes) deps.trackReaction?.(item.messageId, m.key, targetId);
        else deps.trackReaction?.(item.messageId, m.key);
      } catch (err) {
        deps.logger.warn(
          { messageId: item.messageId, err: err instanceof Error ? err.message : String(err) },
          'could not record the pending reaction',
        );
      }

      return 'queued';
    });
  }

  // Downloads can recover through a usable duplicate. Only serialize ownership
  // of the deterministic staged path, including commit and asynchronous cleanup.
  const pending = new Map<string, Promise<IngestOutcome>>();
  function serialize(key: string, capture: () => Promise<IngestOutcome>): Promise<IngestOutcome> {
    const previous = pending.get(key) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(capture);
    pending.set(key, operation);
    return operation.finally(() => {
      if (pending.get(key) === operation) pending.delete(key);
    });
  }

  return { ingest: ingestOne, setGroups };
}
