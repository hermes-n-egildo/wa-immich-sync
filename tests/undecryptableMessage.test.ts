import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import makeWASocket, { initAuthCreds, type WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';
import { silentWaServer } from './helpers/silentWaServer.ts';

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

  // Never answers, so every query times out.
  const server = await silentWaServer();
  cleanups.push(server.close);
  const sock: WASocket = makeWASocket({
    waWebSocketUrl: server.url,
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
    logger: pino({ level: 'trace' }, { write: (line: string) => void logs.push(line) }),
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
  const receipts = logs
    .map((line) => JSON.parse(line) as { msg: string; xml?: string })
    .filter(({ msg, xml }) => msg === 'xml send' && xml?.startsWith('<receipt'))
    .map(({ xml }) => xml!.replaceAll("'", '"'));
  expect(receipts).toHaveLength(1);
  // Baileys logs the above before it writes the receipt, and this after.
  await expect
    .poll(() =>
      logs
        .map((line) => JSON.parse(line) as { msg: string; msgAttrs?: { id: string } })
        .some(({ msg, msgAttrs }) => msg === 'sent retry receipt' && msgAttrs?.id === 'TESTUNDECRYPTABLE'),
    )
    .toBe(true);
  const [receipt] = receipts;
  expect(receipt).toMatch(/^<receipt [^>]*type="retry"/);
  expect(receipt).toMatch(/^<receipt [^>]*to="120363000000000000@g\.us"/);
  expect(receipt).toMatch(/^<receipt [^>]*participant="900000000002@lid"/);
  expect(receipt).toMatch(/<retry [^>]*id="TESTUNDECRYPTABLE"/);
}, 20_000);
