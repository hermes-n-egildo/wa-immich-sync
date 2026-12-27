import { afterEach, expect, it } from 'vitest';
import makeWASocket, { initAuthCreds, type WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';
import { relayAndConfirm } from '../src/sync/reactions.ts';
import { silentWaServer } from './helpers/silentWaServer.ts';

/**
 * Checks relayAndConfirm against the real library's sending code. The server's
 * answers are injected as the event Baileys turns them into, not received.
 */

const GROUP = '120363000000000000@g.us';
const ME = { id: '15550000001:2@s.whatsapp.net', lid: '900000000001:2@lid' };
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

async function connect(onOutgoing?: (message: object) => void): Promise<WASocket> {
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
    patchMessageBeforeSending: (m) => {
      onOutgoing?.(m);
      return m;
    },
    logger: pino({ level: 'silent' }),
  });
  cleanups.push(() => sock.end(undefined));
  await expect.poll(() => sock.ws.isOpen, { timeout: 2_000 }).toBe(true);
  return sock;
}

const message = { reactionMessage: { key: { remoteJid: GROUP, id: 'A1' }, text: 'X', senderTimestampMs: 1 } };

function react(sock: WASocket, timeoutMs?: number) {
  const state = { written: false, settled: false, id: '' };
  const relayMessage: WASocket['relayMessage'] = async (jid, m, opts) => {
    state.id = opts.messageId!;
    const id = await sock.relayMessage(jid, m, { ...opts, useCachedGroupMetadata: true });
    state.written = true;
    return id;
  };
  const done = relayAndConfirm({ ws: sock.ws, relayMessage }, GROUP, message, timeoutMs).finally(() => {
    state.settled = true;
  });
  done.catch(() => {});
  return { done, state };
}

const ack = (sock: WASocket, id: string, extra = {}, content?: object[]) =>
  sock.ws.emit('CB:ack,class:message', {
    tag: 'ack',
    attrs: { id, from: GROUP, class: 'message', ...extra },
    content,
  });

it('hands the reaction itself to the hook for outgoing messages', async () => {
  // The reactor recognises a first send by it.
  const seen: unknown[] = [];
  const sock = await connect((m) => seen.push((m as typeof message).reactionMessage));
  const { state } = react(sock);
  await expect.poll(() => state.written).toBe(true);
  expect(seen.length).toBeGreaterThan(0);
  for (const reaction of seen) expect(reaction).toBe(message.reactionMessage);
});

it('resolves only when the server accepts the reaction', async () => {
  const sock = await connect();
  const { done, state } = react(sock);
  await expect.poll(() => state.written).toBe(true);
  ack(sock, 'another message');
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(state.settled).toBe(false);
  ack(sock, state.id);
  await done;
});

it.each([
  ['an attribute', { error: '479' }, undefined],
  ['a child', {}, [{ tag: 'error', attrs: { code: '479' } }]],
])('rejects when the server refuses it with %s', async (_form, attrs, content) => {
  const sock = await connect();
  const { done, state } = react(sock);
  await expect.poll(() => state.written).toBe(true);
  ack(sock, state.id, attrs, content);
  await expect(done).rejects.toThrow('refused the message (479)');
});

it('rejects when the server never answers, and stops listening', async () => {
  const sock = await connect();
  const before = sock.ws.listenerCount('CB:ack,class:message');
  // These events are not documented. Baileys relying on them itself shows they still exist.
  expect(before).toBeGreaterThan(0);
  expect(sock.ws.listenerCount('CB:notification')).toBeGreaterThan(0);
  await expect(react(sock, 50).done).rejects.toThrow('did not confirm');
  expect(sock.ws.listenerCount('CB:ack,class:message')).toBe(before);
});

it('lets other sends to the group go ahead while it waits for the answer', async () => {
  const sock = await connect();
  const { state } = react(sock);
  await expect.poll(() => state.written).toBe(true);
  // Answering a member's resend request needs the same lock.
  await sock.relayMessage(GROUP, message, { messageId: 'OTHER', useCachedGroupMetadata: true });
  expect(state.settled).toBe(false);
});
