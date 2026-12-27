import { downloadMediaMessage, type WAMessage, type WASocket } from '@whiskeysockets/baileys';

export interface DownloadDeps {
  /** Injectable downloader for tests. */
  download?: typeof downloadMediaMessage;
  logger?: { info?: (...args: unknown[]) => void };
  /** How long the phone may take to upload expired media again. */
  reuploadTimeoutMs?: number;
}

const REUPLOAD_TIMEOUT_MS = 60_000;

/**
 * Returns a download of a message's media that can be called again to retry it.
 * WhatsApp deletes media after some time; the linked account's phone is then asked to
 * upload it again. Baileys itself waits for the answer until the connection closes,
 * which would hold up the messages after this one for as long as the phone is off.
 * So there is a limit, after which it is not asked again. If the request itself fails,
 * for example because the connection was lost, the next try asks again.
 */
export function mediaDownload(
  sock: Pick<WASocket, 'updateMediaMessage'>,
  message: WAMessage,
  { download = downloadMediaMessage, logger, reuploadTimeoutMs = REUPLOAD_TIMEOUT_MS }: DownloadDeps = {},
): () => Promise<Buffer> {
  let gaveUp = false;
  const reuploadRequest = async (expired: WAMessage): Promise<WAMessage> => {
    if (gaveUp) throw new Error('media has expired, and the phone did not upload it again');
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        gaveUp = true;
        reject(new Error('media has expired, and the phone did not upload it again in time'));
      }, reuploadTimeoutMs);
    });
    return Promise.race([sock.updateMediaMessage(expired), timeout]).finally(() => clearTimeout(timer));
  };
  // Baileys needs a logger here, or it fails before asking. What it logs is replaced,
  // because it includes the sender's number.
  const info = (): void => logger?.info?.({ rawId: message.key.id }, 'media has expired; asking the phone to upload it again');
  return () => download(message, 'buffer', {}, { reuploadRequest, logger: { info } } as never) as Promise<Buffer>;
}
