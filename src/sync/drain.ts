import { openAsBlob } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ImmichClient, UploadMeta } from '../immich/client.ts';
import { ImmichHttpError } from '../immich/client.ts';
import type { OutboxRow, OutboxStore } from './outboxStore.ts';
import { backoffDelayMs } from '../util/backoff.ts';

type DrainLogger = {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
};

export interface DrainDeps {
  immich?: Pick<ImmichClient, 'uploadBlob' | 'ensureAlbum' | 'addToAlbum'>;
  getImmich?: (targetId: string) => Pick<ImmichClient, 'uploadBlob' | 'ensureAlbum' | 'addToAlbum'>;
  outbox: Pick<OutboxStore, 'due' | 'markSyncedAndRemove' | 'defer' | 'remove'>;
  logger: DrainLogger;
  batchSize: number;
  /** Intentionally paused accounts retain rows without attempts or backoff. */
  excludedTargets?: readonly string[];
  baseBackoffMs: number;
  maxBackoffMs: number;
  /** Loop period. Only used when autoStart is not false. */
  intervalMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Start the timer loop. Tests drive tick() by hand instead. */
  autoStart?: boolean;
  /**
   * A row whose staged file is confirmed terminal (missing with its parent
   * directory present, not a regular file, or empty) is only dropped once it
   * has been retried this many times. Below the threshold it defers instead,
   * so a one-off race (a concurrent writer still finalising the file) gets a
   * second look before the message is given up on. Defaults to 3.
   */
  dropAfterAttempts?: number;
  /**
   * Upper bound on how many rows a single tick may drop. Without this, a
   * whole-directory outage (STAGING_DIR misconfigured, bind mount not ready,
   * NAS unreachable) makes every row in the batch look terminal at once and
   * one tick can empty the entire outbox. Defaults to 5.
   */
  maxDropsPerTick?: number;
  /** Called after each message is recorded as synced. Must not throw. */
  onSynced?: (messageId: string, targetId?: string) => void;
}

export interface DrainTally {
  uploaded: number;
  deferred: number;
  /** Terminal failures dropped instead of retried — see `dropRow`. */
  dropped: number;
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Never throws: a directory that can't be stat'd is treated as absent. */
async function dirExists(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isDirectory();
  } catch {
    return false;
  }
}

/** Safe on any thrown value, unlike `(err as Error).message` which crashes on non-Error throws. */
function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type ImmichPhase = 'target credential' | 'upload' | 'album lookup' | 'album filing';

function safeImmichFailure(err: unknown, phase: ImmichPhase): string {
  if (phase === 'target credential') return 'Target credential unavailable; queued for retry';
  if (err instanceof ImmichHttpError) return `Immich ${phase} failed (HTTP ${err.status}); queued for retry`;
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return `Immich ${phase} timed out; queued for retry`;
  if (err instanceof TypeError) return `Immich ${phase} connection failed; queued for retry`;
  return `Immich ${phase} failed; queued for retry`;
}

type StageStatus =
  | { kind: 'ok' }
  /** Parent directory itself is gone — looks like an outage, not a dead row. */
  | { kind: 'outage' }
  /** The file will never become uploadable: missing (parent present), not a regular file, or empty. */
  | { kind: 'terminal'; reason: string }
  /** stat() failed for a reason other than ENOENT — transient, defer as usual. */
  | { kind: 'error'; err: unknown };

/**
 * Classify the staged file before it is opened. `fs.openAsBlob()` does not
 * propagate errno codes on failure (it throws a generic ERR_INVALID_ARG_VALUE
 * regardless of cause), so a missing file can't be distinguished from any
 * other open failure by catching it directly — `stat` is used instead, since
 * `fs/promises.stat` still reports ENOENT faithfully.
 *
 * A bare ENOENT is not enough to call a row terminal: if the file's parent
 * directory is also gone, every row in the batch will look the same way, and
 * that pattern means a directory outage (changed STAGING_DIR, a bind mount
 * not ready yet, a NAS that dropped off), not dead rows. Only a missing file
 * with a present parent directory — or a present-but-unusable file — is
 * terminal.
 */
async function stageFileStatus(filePath: string): Promise<StageStatus> {
  let stats;
  try {
    stats = await stat(filePath);
  } catch (err) {
    if (!isEnoent(err)) return { kind: 'error', err };
    const parentPresent = await dirExists(dirname(filePath));
    return parentPresent ? { kind: 'terminal', reason: 'staged file missing' } : { kind: 'outage' };
  }
  if (!stats.isFile()) return { kind: 'terminal', reason: 'staged path is not a regular file' };
  if (stats.size === 0) return { kind: 'terminal', reason: 'staged file is empty' };
  return { kind: 'ok' };
}

/**
 * Move queued media into Immich.
 *
 * Never contacts WhatsApp: every field needed was captured at ingest, so a
 * retry hours later behaves exactly like the first attempt. A failure defers
 * the row with exponential backoff and leaves both the row and its staged file
 * untouched, so nothing is ever lost to an Immich outage.
 *
 * One failure mode is terminal rather than transient: the staged file itself
 * is unusable (partial cleanup, manual deletion, a crash between unlink and
 * row delete, or a zero-byte/non-file artifact). Deferring that row would
 * retry a dead file forever, and it would also permanently block re-ingest —
 * `ingest.known()` treats any existing outbox row as already handled, so the
 * message could never be captured again even if it resurfaces via history
 * sync or a zip backfill. That row is dropped instead: loudly logged, removed
 * from the outbox, and left out of `synced`.
 *
 * Be clear about what dropping buys. It unblocks re-ingest in principle, but
 * nothing re-delivers the message on its own: live upserts only carry new
 * traffic, and `startBackfill` pages backwards from the oldest anchor, away
 * from a dropped message rather than toward it. In practice the media is lost
 * unless an operator notices the ERROR line and re-imports a chat export. That
 * is still strictly better than deferring, which loses the media AND wedges
 * the row AND re-warns every tick forever. Two guards keep a directory-level
 * outage from being mistaken for
 * a batch of dead rows: a row is only dropped once it has earned it
 * (`dropAfterAttempts`), and a single tick can only drop so many
 * (`maxDropsPerTick`) before it stops and leaves the rest for next time.
 */
export function startDrain(deps: DrainDeps) {
  const now = deps.now ?? Date.now;
  const intervalMs = deps.intervalMs ?? 30_000;
  const dropAfterAttempts = deps.dropAfterAttempts ?? 3;
  const maxDropsPerTick = deps.maxDropsPerTick ?? 5;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  // One worker owns each account's staged files. Scanning remains independent
  // so new work for idle accounts is not held behind another account's HTTP wait.
  const activeTargets = new Map<string, Promise<void>>();

  function deferRow(row: OutboxRow, err: unknown, tally: DrainTally, phase?: ImmichPhase): void {
    const message = deps.getImmich && phase ? safeImmichFailure(err, phase) : errMessage(err);
    const delay = backoffDelayMs(row.attempts, {
      baseMs: deps.baseBackoffMs,
      maxMs: deps.maxBackoffMs,
      jitterRatio: 0.2,
    });
    deps.outbox.defer(row.messageId, message, now() + delay, row.targetId);
    tally.deferred += 1;
    deps.logger.warn(
      { targetId: row.targetId ?? 'default', messageId: row.messageId, attempts: row.attempts + 1, retryInMs: delay, err: message },
      'drain deferred',
    );
  }

  function dropRow(row: OutboxRow, tally: DrainTally, reason: string): void {
    deps.outbox.remove(row.messageId, row.targetId);
    tally.dropped += 1;
    deps.logger.error(
      { messageId: row.messageId, filePath: row.filePath, attempts: row.attempts, reason },
      'drain dropped row: staged file unusable, cannot retry',
    );
  }

  async function tickAt(at: number): Promise<DrainTally> {
    const tally: DrainTally = { uploaded: 0, deferred: 0, dropped: 0 };
    if (stopped) return tally;

    const processRows = async (rows: OutboxRow[]) => {
      for (const row of rows) {
        const status = await stageFileStatus(row.filePath);

        if (status.kind === 'error') {
          deferRow(row, status.err, tally);
          continue;
        }

        if (status.kind === 'outage') {
          deferRow(row, new Error('staged directory missing'), tally);
          continue;
        }

        if (status.kind === 'terminal') {
          if (row.attempts < dropAfterAttempts) {
            deferRow(row, new Error(status.reason), tally);
            continue;
          }
          // A directory-wide outage can make every row in the batch look
          // terminal at once; cap the damage a single tick can do and leave
          // the rest for the next tick rather than emptying the queue.
          if (tally.dropped >= maxDropsPerTick) break;
          dropRow(row, tally, status.reason);
          continue;
        }

        let blob: Blob;
        let phase: ImmichPhase | undefined = 'target credential';
        try {
          blob = await openAsBlob(row.filePath, { type: row.mimeType });
        } catch (err) {
          deferRow(row, err, tally);
          continue;
        }

        try {
          const targetId = row.targetId ?? 'default';
          const immich = deps.getImmich ? deps.getImmich(targetId) : targetId === 'default' ? deps.immich : undefined;
          if (!immich) throw new Error('No destination configured');
          const meta: UploadMeta = {
            messageId: row.messageId,
            fileName: row.fileName,
            mimeType: row.mimeType,
            timestamp: new Date(row.capturedAt),
          };
          phase = 'upload';
          const uploaded = await immich.uploadBlob(blob, meta);

          if (row.albumName) {
            phase = 'album lookup';
            const albumId = await immich.ensureAlbum(row.albumName);
            phase = 'album filing';
            await immich.addToAlbum(albumId, uploaded.assetId);
          }

          // Record and dequeue atomically, then drop the staged bytes. A crash
          // before the unlink leaves an orphan, which the startup sweep clears.
          phase = undefined; // local SQLite/notification failures are not upstream errors
          deps.outbox.markSyncedAndRemove(row, uploaded.assetId, uploaded.status);
          if (row.targetId) deps.onSynced?.(row.messageId, row.targetId);
          else deps.onSynced?.(row.messageId);

          // The row is already synced at this point — a failed unlink (EACCES,
          // EPERM, EBUSY, EROFS, EIO; `force: true` only swallows ENOENT) must
          // not turn a real success into a phantom deferral. `defer` would run
          // an UPDATE against a row that's already gone, silently doing
          // nothing while the tally lies about what happened. Warn and move on
          // instead — the startup sweep reclaims orphaned staged files.
          try {
            await rm(row.filePath, { force: true });
          } catch (rmErr) {
            deps.logger.warn(
              { messageId: row.messageId, filePath: row.filePath, err: errMessage(rmErr) },
              'staged file left behind after sync; the startup sweep will reclaim it',
            );
          }

          tally.uploaded += 1;
          deps.logger.info(
            { targetId: row.targetId ?? 'default', messageId: row.messageId, assetId: uploaded.assetId, status: uploaded.status },
            'synced',
          );
        } catch (err) {
          deferRow(row, err, tally, phase);
        }
      }
    };
    const groups = new Map<string, OutboxRow[]>();
    for (const row of deps.outbox.due(at, deps.batchSize, [...activeTargets.keys(), ...(deps.excludedTargets ?? [])])) {
      const target = row.targetId ?? 'default';
      if (activeTargets.has(target)) continue;
      const rows = groups.get(target) ?? [];
      rows.push(row);
      groups.set(target, rows);
    }
    // Separate targets progress concurrently, each with a bounded HTTP request.
    const started: Promise<void>[] = [];
    for (const [target, rows] of groups) {
      const worker = processRows(rows).finally(() => activeTargets.delete(target));
      activeTargets.set(target, worker);
      started.push(worker);
    }
    await Promise.all(started);
    return tally;
  }

  function tick(): Promise<DrainTally> { return tickAt(now()); }

  function loop(): void {
    if (stopped) return;
    void tick().catch((err) => {
      deps.logger.error({ err: errMessage(err) }, 'drain tick failed');
    });
    // Schedule from the scan, not from completion of its slowest account.
    timer = setTimeout(loop, intervalMs);
  }

  function stop(): Promise<void> {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    return Promise.allSettled([...activeTargets.values()]).then(() => undefined);
  }

  if (deps.autoStart !== false) timer = setTimeout(loop, intervalMs);

  return { stop, tick, tickAt };
}
