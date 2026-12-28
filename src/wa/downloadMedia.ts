import { downloadMediaMessage, type WAMessage } from '@whiskeysockets/baileys';

/** The deadline covers waiting for a connection as well as the phone's answer. */
export interface MediaRequester {
  updateMediaMessage: (message: WAMessage, signal: AbortSignal) => Promise<WAMessage>;
}

export interface DownloadDeps {
  /** Injectable downloader for tests. */
  download?: typeof downloadMediaMessage;
  logger?: { info?: (...args: unknown[]) => void };
  /** How long the phone may take to upload expired media again. */
  reuploadTimeoutMs?: number;
}

const REUPLOAD_TIMEOUT_MS = 60_000;

/** Recovery has exhausted its per-message budget, including reconnects. */
export class MediaReuploadTimeoutError extends Error {}

/**
 * Returns a download of a message's media that can be called again to retry it.
 * WhatsApp deletes media after some time; the linked account's phone is then asked to
 * upload it again. Baileys itself waits for the answer until the connection closes,
 * which would hold up the messages after this one for as long as the phone is off.
 * So there is a limit, after which it is not asked again. If the request itself fails,
 * for example because the connection was lost, the next try asks again.
 */
export function mediaDownload(
  sock: MediaRequester,
  message: WAMessage,
  { download = downloadMediaMessage, logger, reuploadTimeoutMs = REUPLOAD_TIMEOUT_MS }: DownloadDeps = {},
): () => Promise<Buffer> {
  let gaveUp = false;
  // Keep the original monotonic deadline when a disconnect starts another try.
  let deadline: number | undefined;
  const expiredError = () => new MediaReuploadTimeoutError('media has expired, and the phone did not upload it again in time');
  const reuploadRequest = async (expired: WAMessage): Promise<WAMessage> => {
    deadline ??= performance.now() + reuploadTimeoutMs;
    const remainingMs = deadline - performance.now();
    if (gaveUp || remainingMs <= 0) {
      gaveUp = true;
      throw expiredError();
    }
    let timer: NodeJS.Timeout | undefined;
    const controller = new AbortController();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        gaveUp = true;
        const error = expiredError();
        controller.abort(error);
        reject(error);
      }, remainingMs);
    });
    const request = Promise.resolve().then(() => sock.updateMediaMessage(expired, controller.signal));
    return Promise.race([request, timeout]).finally(() => clearTimeout(timer));
  };
  // Baileys needs a logger here, or it fails before asking. What it logs is replaced,
  // because it includes the sender's number.
  const info = (): void => logger?.info?.({ rawId: message.key.id }, 'media has expired; asking the phone to upload it again');
  return () => download(message, 'buffer', {}, { reuploadRequest, logger: { info } } as never) as Promise<Buffer>;
}
