import { afterEach, expect, it, vi } from 'vitest';
import makeWASocket, { initAuthCreds, type WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';
import { AWAIT_SERVER_ACK } from '../src/sync/reactions.ts';
import { silentWaServer } from './helpers/silentWaServer.ts';

/**
 * `awaitServerAck` is missing from Baileys' types, so nothing but this test
 * would notice an upgrade dropping it: reactions would then count as delivered
 * the moment they are written to the socket.
 */

const GROUP = '120363000000000000@g.us';
const ME = { id: '15550000001:2@s.whatsapp.net', lid: '900000000001:2@lid' };
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

async function connect(checkOutgoing?: () => void): Promise<WASocket> {
  const store = new Map<string, unknown>();
  const server = await silentWaServer();
  cleanups.push(server.close);
  const creds = initAuthCreds();
  creds.me = ME;
  const sock = makeWASocket({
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
    // A group whose only member is this device: nothing to look up on the server.
    cachedGroupMetadata: async () =>
      ({ id: GROUP, subject: 'g', owner: undefined, addressingMode: 'lid', participants: [{ id: ME.lid }] }) as never,
    defaultQueryTimeoutMs: 2_000,
    patchMessageBeforeSending: (message) => {
      checkOutgoing?.();
      return message;
    },
    logger: pino({ level: 'silent' }),
  });
  cleanups.push(() => sock.end(undefined));
  await expect.poll(() => sock.ws.isOpen, { timeout: 2_000 }).toBe(true);
  return sock;
}

function react(sock: WASocket, id: string) {
  const state = { settled: false };
  const done = sock
    .relayMessage(
      GROUP,
      { reactionMessage: { key: { remoteJid: GROUP, id: 'A1' }, text: 'X', senderTimestampMs: 1 } },
      { ...AWAIT_SERVER_ACK, messageId: id, useCachedGroupMetadata: true },
    )
    .finally(() => {
      state.settled = true;
    });
  done.catch(() => {});
  return { done, state };
}

const ack = (sock: WASocket, id: string, extra = {}) =>
  sock.ws.emit('CB:ack,class:message', {
    tag: 'ack',
    attrs: { id, from: GROUP, class: 'message', ...extra },
  });
const pause = () => new Promise((resolve) => setTimeout(resolve, 300));

it('resolves only when the server accepts the reaction', async () => {
  const sock = await connect();
  const { done, state } = react(sock, 'R1');
  await pause();
  expect(state.settled).toBe(false);
  ack(sock, 'R1');
  await expect(done).resolves.toBe('R1');
});

it('rejects when the server refuses it', async () => {
  const sock = await connect();
  const { done } = react(sock, 'R2');
  await pause();
  ack(sock, 'R2', { error: '479' });
  await expect(done).rejects.toThrow('Server rejected the message');
});

it('rejects when the server never answers', async () => {
  const sock = await connect();
  await expect(react(sock, 'R3').done).rejects.toThrow('Timed Out');
});

it('lets the last check cancel a first send and a resend', async () => {
  const sock = await connect(() => {
    throw new Error('out of date');
  });
  const written = vi.spyOn(sock.ws, 'send');
  await expect(react(sock, 'R4').done).rejects.toThrow('out of date');
  // How Baileys answers a device that asks for a message again.
  const resend = sock.relayMessage(
    GROUP,
    { reactionMessage: { key: { remoteJid: GROUP, id: 'A1' }, text: 'X' } },
    { messageId: 'R4', participant: { jid: '900000000002@lid', count: 1 } },
  );
  await expect(resend).rejects.toThrow('out of date');
  expect(written).not.toHaveBeenCalled();
});
