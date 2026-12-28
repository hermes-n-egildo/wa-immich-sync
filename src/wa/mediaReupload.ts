import {
  assertMediaContent,
  decryptMediaRetryData,
  encryptMediaRetryRequest,
  getUrlFromDirectPath,
  proto,
  type BaileysEventMap,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';

type ReuploadSocket = Pick<WASocket, 'authState' | 'ev' | 'getMediaHost' | 'sendNode'>;

/**
 * Baileys' updateMediaMessage waits indefinitely. Use its protocol helpers with
 * our cancellable response wait so abandoned items leave no event listeners.
 * The caller's signal also covers waiting for a usable connection.
 */
export async function requestMediaReupload(
  sock: ReuploadSocket,
  message: WAMessage,
  signal: AbortSignal,
  assertActive: () => void = () => signal.throwIfAborted(),
): Promise<WAMessage> {
  assertActive();
  const content = assertMediaContent(message.message);
  const me = sock.authState.creds.me?.id;
  if (!me || !content.mediaKey) throw new Error('media reupload needs a linked device and media key');
  const node = encryptMediaRetryRequest(message.key, content.mediaKey, me);

  return new Promise((resolve, reject) => {
    let finished = false;
    let sent = false;
    let directPath: string | undefined;
    const clean = () => {
      sock.ev.off('messages.media-update', onMedia);
      sock.ev.off('connection.update', onConnection);
      signal.removeEventListener('abort', onAbort);
    };
    const fail = (err: unknown) => {
      if (finished) return;
      finished = true;
      clean();
      reject(err);
    };
    const complete = () => {
      if (finished || !sent || !directPath) return;
      try {
        assertActive();
        const url = getUrlFromDirectPath(directPath, sock.getMediaHost());
        content.directPath = directPath;
        content.url = url;
        finished = true;
        clean();
        sock.ev.emit('messages.update', [{ key: message.key, update: { message: message.message } }]);
        resolve(message);
      } catch (err) {
        // Event delivery can throw too; the caller still needs a settled result.
        finished = true;
        clean();
        reject(err);
      }
    };
    const onAbort = () => fail(signal.reason);
    const onConnection = ({ connection }: BaileysEventMap['connection.update']) => {
      if (connection === 'close') fail(new Error('Connection Closed'));
    };
    const onMedia = (updates: BaileysEventMap['messages.media-update']) => {
      if (finished || directPath) return;
      const result = updates.find(({ key }) => key.id === message.key.id && key.remoteJid === message.key.remoteJid);
      if (!result) return;
      try {
        assertActive();
        if (result.error) throw new Error('the phone could not upload the expired media again');
        if (!result.media) throw new Error('media reupload response is missing');
        const media = decryptMediaRetryData(result.media, content.mediaKey!, message.key.id!);
        if (media.result !== proto.MediaRetryNotification.ResultType.SUCCESS || !media.directPath) {
          throw new Error('the phone could not upload the expired media again');
        }
        directPath = media.directPath;
        complete();
      } catch {
        // Upstream errors can include phone numbers or response data.
        fail(new Error('the phone could not upload the expired media again'));
      }
    };
    sock.ev.on('messages.media-update', onMedia);
    sock.ev.on('connection.update', onConnection);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) return onAbort();
    try {
      assertActive();
      void sock.sendNode(node).then(() => { sent = true; complete(); }, fail);
    } catch (err) {
      fail(err);
    }
  });
}
