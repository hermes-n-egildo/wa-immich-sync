import { EventEmitter, getEventListeners } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import {
  aesEncryptGCM,
  hkdf,
  proto,
  type BaileysEventMap,
  type WAMessage,
} from '@whiskeysockets/baileys';
import { mediaDownload } from '../src/wa/downloadMedia.ts';
import { requestMediaReupload } from '../src/wa/mediaReupload.ts';

// Synthetic phone responses through the same public protocol helpers as Baileys.
const mediaKey = Buffer.alloc(32, 7);
function response(key: WAMessage['key'], result = proto.MediaRetryNotification.ResultType.SUCCESS, directPath = '/new') {
  const iv = Buffer.alloc(12, 3);
  const retryKey = hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' });
  const payload = proto.MediaRetryNotification.encode({ result, directPath }).finish();
  return { key, media: { iv, ciphertext: aesEncryptGCM(payload, retryKey, iv, Buffer.from(key.id!)) } };
}

function setup(sendNode = vi.fn(async () => {})) {
  const ev = new EventEmitter();
  const updates = vi.fn();
  ev.on('messages.update', updates);
  const sock = {
    ev,
    sendNode,
    authState: { creds: { me: { id: '15550000001:2@s.whatsapp.net' } } },
    getMediaHost: () => 'mmg.whatsapp.net',
  } as unknown as Parameters<typeof requestMediaReupload>[0];
  const message = {
    key: { id: 'M1', remoteJid: 'g@g.us', participant: '15550000002@lid', fromMe: false },
    message: { imageMessage: { mediaKey, directPath: '/old', url: 'https://mmg.whatsapp.net/old' } },
  } as WAMessage;
  const controller = new AbortController();
  const run = () => requestMediaReupload(sock, message, controller.signal);
  const answer = (items: BaileysEventMap['messages.media-update'] = [response(message.key)]) =>
    ev.emit('messages.media-update', items);
  const expectClean = () => {
    expect(ev.listenerCount('messages.media-update')).toBe(0);
    expect(ev.listenerCount('connection.update')).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  };
  const expectUnchanged = () => {
    expect(message.message!.imageMessage!.directPath).toBe('/old');
    expect(updates).not.toHaveBeenCalled();
  };
  return { sock, ev, updates, sendNode, message, controller, run, answer, expectClean, expectUnchanged };
}
afterEach(() => vi.useRealTimers());

it.each(['send-first', 'response-first'])('waits for send and matching response, cleans listeners (%s)', async (order) => {
  let sent!: () => void;
  const s = setup(vi.fn(() => new Promise<void>((resolve) => { sent = resolve; })));
  const promise = s.run();
  expect(s.sendNode).toHaveBeenCalledOnce();
  expect(s.sendNode).toHaveBeenCalledWith(expect.objectContaining({
    tag: 'receipt', attrs: { id: 'M1', to: '15550000001@s.whatsapp.net', type: 'server-error' },
  }));
  if (order === 'send-first') {
    sent();
    await Promise.resolve();
    s.answer([response({ ...s.message.key, id: 'OTHER' }), response({ ...s.message.key, remoteJid: 'other@g.us' })]);
    s.expectUnchanged();
    s.answer();
  } else {
    s.answer();
    s.expectUnchanged();
    sent();
  }
  await expect(promise).resolves.toBe(s.message);
  expect(s.message.message!.imageMessage).toMatchObject({ directPath: '/new', url: 'https://mmg.whatsapp.net/new' });
  expect(s.updates).toHaveBeenCalledOnce();
  s.expectClean();
  s.answer();
  s.controller.abort();
  expect(s.updates).toHaveBeenCalledOnce();
});

it.each(['abort', 'close', 'send-reject', 'send-throw', 'phone-error', 'bad-response', 'missing-path', 'unavailable']) (
  'cleans listeners and leaves no update after %s', async (failure) => {
    let rejectSend!: (err: Error) => void;
    const sendNode = vi.fn(() => new Promise<void>((_, reject) => { rejectSend = reject; }));
    if (failure === 'send-throw') sendNode.mockImplementation(() => { throw new Error('send failed'); });
    const s = setup(sendNode);
    const outcome = expect(s.run()).rejects.toThrow();
    switch (failure) {
      case 'abort': s.controller.abort(new Error('deadline')); break;
      case 'close': s.ev.emit('connection.update', { connection: 'close' }); break;
      case 'send-reject': rejectSend(new Error('send failed')); break;
      case 'phone-error': s.answer([{ key: s.message.key, error: new Error('private response') as NonNullable<BaileysEventMap['messages.media-update'][number]['error']> }]); break;
      case 'bad-response': s.answer([{ key: s.message.key, media: { ciphertext: Buffer.alloc(1), iv: Buffer.alloc(12) } }]); break;
      case 'missing-path': s.answer([response(s.message.key, proto.MediaRetryNotification.ResultType.SUCCESS, '')]); break;
      case 'unavailable': s.answer([response(s.message.key, proto.MediaRetryNotification.ResultType.NOT_FOUND)]); break;
    }
    await outcome;
    s.expectClean();
    s.answer();
    s.expectUnchanged();
  },
);

it('does not send at all for an already abandoned request', async () => {
  const s = setup();
  s.controller.abort(new Error('deadline'));
  await expect(s.run()).rejects.toThrow('deadline');
  expect(s.sendNode).not.toHaveBeenCalled();
  s.expectClean();
});

it('does not publish an early response if sending subsequently fails', async () => {
  let fail!: (err: Error) => void;
  const s = setup(vi.fn(() => new Promise<void>((_, reject) => { fail = reject; })));
  const outcome = expect(s.run()).rejects.toThrow('send failed');
  s.answer();
  fail(new Error('send failed'));
  await outcome;
  s.expectUnchanged();
  s.expectClean();
});

it('does not publish an early response if the deadline expires before send completes', async () => {
  let sent!: () => void;
  const s = setup(vi.fn(() => new Promise<void>((resolve) => { sent = resolve; })));
  const outcome = expect(s.run()).rejects.toThrow('deadline');
  s.answer();
  s.controller.abort(new Error('deadline'));
  sent();
  await outcome;
  s.expectUnchanged();
  s.expectClean();
});

it('the download deadline removes response listeners and ignores a late phone answer', async () => {
  vi.useFakeTimers();
  const s = setup();
  const download = mediaDownload({ updateMediaMessage: (m, signal) => requestMediaReupload(s.sock, m, signal) }, s.message, {
    reuploadTimeoutMs: 20,
    download: (async (m, _type, _options, ctx) => {
      await ctx!.reuploadRequest(m);
      return Buffer.from('photo');
    }) as typeof import('@whiskeysockets/baileys').downloadMediaMessage,
  });
  const outcome = expect(download()).rejects.toThrow('in time');
  await vi.advanceTimersByTimeAsync(20);
  await outcome;
  s.expectClean();
  s.answer();
  s.expectUnchanged();
  await expect(download()).rejects.toThrow('media has expired');
  expect(s.sendNode).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['response', 'send'])('does not publish when the deadline passes before %s but the timer is delayed', async (stage) => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  let sent!: () => void;
  const s = setup(stage === 'send' ? vi.fn(() => new Promise<void>((resolve) => { sent = resolve; })) : undefined);
  try {
    const run = mediaDownload({ updateMediaMessage: (m, signal, assertActive) => requestMediaReupload(s.sock, m, signal, assertActive) }, s.message, {
      reuploadTimeoutMs: 20,
      download: (async (m, _type, _options, ctx) => {
        await ctx!.reuploadRequest(m);
        return Buffer.from('photo');
      }) as typeof import('@whiskeysockets/baileys').downloadMediaMessage,
    });
    const done = run().catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.sendNode).toHaveBeenCalledOnce();
    if (stage === 'send') s.answer();
    clock.mockReturnValue(21);
    if (stage === 'send') sent();
    else s.answer();
    await vi.advanceTimersByTimeAsync(0);
    expect((await done as Error).message).toContain('media has expired');
    s.expectUnchanged();
    s.expectClean();
    expect(vi.getTimerCount()).toBe(0);
  } finally { clock.mockRestore(); vi.useRealTimers(); }
});
