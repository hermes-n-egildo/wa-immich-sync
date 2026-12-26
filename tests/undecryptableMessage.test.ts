import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import makeWASocket, { initAuthCreds, type WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';

/**
 * Drives the real Baileys receive path, no mocks. When a group message cannot
 * be decrypted, Baileys asks the linked phone for a copy and sends the author
 * a retry receipt. On 6.7.x a failed phone request was an unhandled rejection:
 * the process died before the retry receipt went out, WhatsApp redelivered the
 * same message on the next boot, and the daemon crash-looped.
 */

const cleanups: (() => void)[] = [];
const rejections: unknown[] = [];
const onRejection = (err: unknown) => void rejections.push(err);

afterEach(() => {
  process.off('unhandledRejection', onRejection);
  for (const fn of cleanups.splice(0).reverse()) fn();
});

/** Accepts the WebSocket upgrade, then never answers: every query times out. */
async function silentServer(): Promise<string> {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (head) => {
      const key = /sec-websocket-key: (.+)\r\n/i.exec(head.toString())![1];
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    cleanups.push(() => socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => server.close());
  return `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
}

it('survives a failed phone request for an undecryptable message and still asks the author to resend', async () => {
  process.on('unhandledRejection', onRejection);
  const logs: string[] = [];
  const store = new Map<string, unknown>();
  const creds = initAuthCreds();
  creds.me = { id: '15550000001:2@s.whatsapp.net', lid: '900000000001:2@lid' };
  creds.account = {
    details: randomBytes(8),
    accountSignatureKey: randomBytes(32),
    accountSignature: randomBytes(64),
    deviceSignature: randomBytes(64),
  };

  const sock: WASocket = makeWASocket({
    waWebSocketUrl: await silentServer(),
    auth: {
      creds,
      keys: {
        get: async (type, ids) =>
          Object.fromEntries(ids.map((id) => [id, store.get(`${type}:${id}`)])) as never,
        set: async (data) => {
          for (const [type, entries] of Object.entries(data))
            for (const [id, value] of Object.entries(entries ?? {})) store.set(`${type}:${id}`, value);
        },
      },
    },
    defaultQueryTimeoutMs: 200,
    logger: pino({ level: 'debug' }, { write: (line: string) => void logs.push(line) }),
  });
  cleanups.push(() => sock.end(undefined));
  await expect.poll(() => sock.ws.isOpen, { timeout: 2_000 }).toBe(true);

  sock.ws.emit('CB:message', {
    tag: 'message',
    attrs: {
      id: 'TESTUNDECRYPTABLE',
      from: '120363000000000000@g.us',
      participant: '900000000002@lid',
      addressing_mode: 'lid',
      type: 'media',
      t: String(Math.floor(Date.now() / 1000)),
    },
    content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: randomBytes(100) }],
  });

  const logged = (text: string) => logs.some((line) => line.includes(text));
  await expect.poll(() => logged('failed to decrypt message'), { timeout: 2_000 }).toBe(true);
  // The phone request is delayed by a few seconds inside Baileys.
  await expect
    .poll(() => rejections.length > 0 || logged('failed to send scheduled phone request'), {
      timeout: 12_000,
    })
    .toBe(true);

  expect(rejections).toEqual([]);
  expect(logged('sent retry receipt')).toBe(true);
}, 20_000);
