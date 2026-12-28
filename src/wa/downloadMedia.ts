import { downloadMediaMessage, type WAMessage } from '@whiskeysockets/baileys';
import { withRetry, type RetryOpts } from '../util/retry.ts';

/** The deadline covers waiting for a connection as well as the phone's answer. */
export interface MediaRequester {
  updateMediaMessage: (message: WAMessage, signal: AbortSignal, assertActive: () => void) => Promise<WAMessage>;
}

export interface DownloadDeps {
  /** Injectable downloader for tests. */
  download?: typeof downloadMediaMessage;
  logger?: { info?: (...args: unknown[]) => void };
  /** Total recovery budget after first asking for expired media. */
  reuploadTimeoutMs?: number;
  /** Omitted for single-attempt ZIP downloads; normal media supplies retry options. */
  retry?: RetryOpts;
  /** Revoked when a completed group lookup no longer authorizes this download. */
  signal?: AbortSignal;
}

const REUPLOAD_TIMEOUT_MS = 60_000;

/** Recovery has exhausted its per-message budget, including reconnects. */
export class MediaReuploadTimeoutError extends Error {}

/** Stop waiting and detach the abort listener even if a dependency ignores cancellation. */
function cancellable<T>(signal: AbortSignal, assertActive: () => void, work: () => Promise<T>): Promise<T> {
  assertActive();
  return new Promise((resolve, reject) => {
    const clean = () => signal.removeEventListener('abort', abort);
    const abort = () => { clean(); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    void Promise.resolve().then(() => {
      assertActive();
      return work();
    }).then((value) => {
      try { assertActive(); resolve(value); } catch (err) { reject(err); } finally { clean(); }
    }, (err) => { clean(); reject(err); });
  });
}

/**
 * Keep one recovery budget across the phone wait, retry delays and CDN reads.
 * No timer runs for an ordinary download until WhatsApp reports expired media.
 * The signal also cancels the real downloader's fetch/body read at the deadline.
 */
export function mediaDownload(
  sock: MediaRequester,
  message: WAMessage,
  { download = downloadMediaMessage, logger, reuploadTimeoutMs = REUPLOAD_TIMEOUT_MS, retry, signal: authorization }: DownloadDeps = {},
): () => Promise<Buffer> {
  let deadline: number | undefined;
  let gaveUp = false;
  const expiredError = () => new MediaReuploadTimeoutError('media has expired, and the phone did not upload it again in time');
  const info = (): void => logger?.info?.({ rawId: message.key.id }, 'media has expired; asking the phone to upload it again');

  return async () => {
    const controller = new AbortController();
    const signal = authorization ? AbortSignal.any([controller.signal, authorization]) : controller.signal;
    const assertActive = () => {
      if (gaveUp || (deadline !== undefined && performance.now() >= deadline)) {
        gaveUp = true;
        controller.abort(expiredError());
      }
      signal.throwIfAborted();
    };
    let timer: NodeJS.Timeout | undefined;
    const armDeadline = () => {
      deadline ??= performance.now() + reuploadTimeoutMs;
      const remainingMs = deadline - performance.now();
      if (gaveUp || remainingMs <= 0) {
        gaveUp = true;
        throw expiredError();
      }
      if (!timer) timer = setTimeout(() => {
        gaveUp = true;
        controller.abort(expiredError());
      }, remainingMs);
    };
    const reuploadRequest = (expired: WAMessage): Promise<WAMessage> => {
      armDeadline();
      return cancellable(signal, assertActive, () => sock.updateMediaMessage(expired, signal, assertActive));
    };
    const sleep = async (ms: number): Promise<void> => {
      let sleepTimer: NodeJS.Timeout | undefined;
      try {
        await cancellable(signal, assertActive, () => retry?.sleep ? retry.sleep(ms) : new Promise<void>((resolve) => {
          sleepTimer = setTimeout(resolve, ms);
        }));
      } finally { clearTimeout(sleepTimer); }
    };
    try {
      // Calling this task again after a transient error retains the first deadline too.
      if (deadline !== undefined) armDeadline();
      return await withRetry(() => cancellable(signal, assertActive, () => download(
        message, 'buffer', { options: { signal } }, { reuploadRequest, logger: { info } } as never,
      ) as Promise<Buffer>), {
        retries: 0,
        ...retry,
        sleep,
        shouldRetry: (err) => !signal.aborted && !(err instanceof MediaReuploadTimeoutError) && (retry?.shouldRetry?.(err) ?? true),
      });
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
}
