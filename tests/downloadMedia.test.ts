import { createCipheriv, createHmac } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { getMediaKeys, type WAMessage } from '@whiskeysockets/baileys';
import { extractMedia } from '../src/wa/mediaExtractor.ts';
import type { AppConfig } from '../src/types.ts';

/** The real Baileys download, with only WhatsApp's media server faked. */
const config = { whitelist: [], mediaTypes: ['image'], backfill: false, albumMode: 'none' } as AppConfig;
const mediaKey = Buffer.alloc(32, 7);

async function encrypted(content: string): Promise<Uint8Array> {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, 'image');
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const data = Buffer.concat([cipher.update(content), cipher.final()]);
  return Buffer.concat([data, createHmac('sha256', macKey!).update(iv).update(data).digest().subarray(0, 10)]);
}

function setup(updateMediaMessage: (m: WAMessage) => Promise<WAMessage>, status = 410, signal?: AbortSignal) {
  const body = encrypted('photo');
  const fetched = vi.fn(async (url: unknown) =>
    String(url).includes('/new') ? new Response(new Uint8Array(await body)) : new Response(null, { status }),
  );
  vi.stubGlobal('fetch', fetched);
  const imageMessage = { mimetype: 'image/jpeg', mediaKey, directPath: '/old', url: 'https://mmg.whatsapp.net/old' };
  const m = { key: { remoteJid: 'g@g.us', id: 'M1', participant: '15550000001@lid' }, message: { imageMessage } } as WAMessage;
  const sock = { updateMediaMessage: vi.fn(updateMediaMessage) };
  const logger = { info: vi.fn(), error: vi.fn() };
  const extract = () =>
    extractMedia(sock, m, config, 'Fam', { logger, signal, retry: { sleep: async () => {} }, reuploadTimeoutMs: 20 });
  return { extract, sock, logger, fetched };
}
afterEach(() => vi.unstubAllGlobals());

it.each([404, 410])('has expired media uploaded again and downloads it (%s)', async (status) => {
  const { extract, logger } = setup(async (m) => {
    m.message!.imageMessage!.directPath = '/new'; // in place, as Baileys does
    return m;
  }, status);
  expect((await extract())?.buffer.toString()).toBe('photo');
  expect(logger.info).toHaveBeenCalledOnce();
  expect(JSON.stringify(logger.info.mock.calls)).not.toContain('15550000001');
});

it('asks again when the connection was lost while asking', async () => {
  let asked = 0;
  const { extract } = setup(async (m) => {
    if (asked++ === 0) throw new Error('Connection Closed');
    m.message!.imageMessage!.directPath = '/new';
    return m;
  });
  expect((await extract())?.buffer.toString()).toBe('photo');
});

it('gives up when the phone does not answer, and asks only once', async () => {
  const { extract, sock, fetched } = setup(() => new Promise(() => {}));
  await expect(extract()).rejects.toThrow('media has expired');
  expect(sock.updateMediaMessage).toHaveBeenCalledOnce();
  expect(fetched).toHaveBeenCalledOnce();
});

it('does not fetch again after authorization is revoked during a phone request', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let answer!: () => void;
  try {
    const { extract, sock, fetched } = setup((m) => new Promise((resolve) => {
      answer = () => {
        m.message!.imageMessage!.directPath = '/new';
        resolve(m);
      };
    }), 410, controller.signal);
    const done = extract().catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(0);
    expect(sock.updateMediaMessage).toHaveBeenCalledOnce();
    controller.abort(new Error('group excluded'));
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(await done).toBe(controller.signal.reason);
    expect(fetched).toHaveBeenCalledOnce();
    expect(sock.updateMediaMessage).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('rejects a phone reply after the deadline even when its timer has not fired', async () => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  let answer!: () => void;
  try {
    const { extract, fetched } = setup((m) => new Promise((resolve) => {
      answer = () => {
        m.message!.imageMessage!.directPath = '/new';
        resolve(m);
      };
    }));
    const done = extract().catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(0);
    expect(typeof answer).toBe('function');
    clock.mockReturnValue(21);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect((await done as Error).message).toContain('media has expired');
    expect(fetched).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { clock.mockRestore(); vi.useRealTimers(); }
});

it('shares one recovery deadline across disconnects and stops retrying when it expires', async () => {
  vi.useFakeTimers();
  try {
    const updateMediaMessage = vi.fn((_m: WAMessage, signal: AbortSignal) => new Promise<WAMessage>((_, reject) => {
      const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        reject(new Error('Connection Closed'));
      }, 55_000);
      signal.addEventListener('abort', onAbort, { once: true });
    }));
    const download = vi.fn(async (m, _type, _opts, ctx) => {
      await ctx.reuploadRequest(m);
      return Buffer.from('photo');
    });
    let settled = false;
    const done = extractMedia({ updateMediaMessage }, {
      key: { id: 'M1', remoteJid: 'g@g.us' }, message: { imageMessage: {} },
    } as WAMessage, config, 'Fam', {
      download: download as typeof import('@whiskeysockets/baileys').downloadMediaMessage,
    }).then(() => { settled = true; return undefined; }, (err: Error) => { settled = true; return err; });
    await vi.advanceTimersByTimeAsync(61_000);
    const settledAtDeadline = settled;
    // Drain even the broken implementation so failed checks leave no live wait.
    await vi.advanceTimersByTimeAsync(170_000);
    const error = await done;
    expect(error?.message).toContain('media has expired');
    expect({ settledAtDeadline, requests: updateMediaMessage.mock.calls.length }).toEqual({ settledAtDeadline: true, requests: 2 });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['backoff', 'cdn'])('keeps the recovery timer active during %s', async (stage) => {
  vi.useFakeTimers();
  try {
    let cdnAborted = false;
    const fetched = vi.fn(async (_url: unknown, options?: RequestInit) => {
      if (fetched.mock.calls.length === 1) return new Response(null, { status: 410 });
      return new Promise<Response>((_, reject) => {
        options?.signal?.addEventListener('abort', () => {
          cdnAborted = true;
          reject(options.signal!.reason);
        }, { once: true });
      });
    });
    vi.stubGlobal('fetch', fetched);
    const sock = { updateMediaMessage: vi.fn(async (m: WAMessage) => {
      if (stage === 'backoff') {
        await new Promise((resolve) => setTimeout(resolve, 59_500));
        throw new Error('Connection Closed');
      }
      m.message!.imageMessage!.directPath = '/new';
      return m;
    }) };
    const message = { key: { id: 'M1', remoteJid: 'g@g.us' }, message: {
      imageMessage: { mediaKey, directPath: '/old', url: 'https://mmg.whatsapp.net/old' },
    } } as WAMessage;
    let settled = false;
    const done = extractMedia(sock, message, config, 'Fam').then(
      () => { settled = true; return undefined; },
      (err: Error) => { settled = true; return err; },
    );
    // Flush the real downloader's synthetic fetch work before advancing the budget.
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(61_000);
    const settledAtDeadline = settled;
    if (!settled) {
      // Unblock the old implementation so a red run leaves no hung test work.
      await vi.advanceTimersByTimeAsync(300_000);
    }
    expect(settledAtDeadline).toBe(true);
    expect((await done)?.message).toContain('media has expired');
    expect(fetched).toHaveBeenCalledTimes(stage === 'backoff' ? 1 : 2);
    if (stage === 'cdn') expect(cdnAborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('cancels a retry delay that does not implement cancellation itself', async () => {
  vi.useFakeTimers();
  try {
    const sleep = vi.fn(() => new Promise<void>(() => {}));
    const updateMediaMessage = vi.fn(async () => { throw new Error('Connection Closed'); });
    const done = extractMedia({ updateMediaMessage }, {
      key: { id: 'M1', remoteJid: 'g@g.us' }, message: { imageMessage: {} },
    } as WAMessage, config, 'Fam', {
      reuploadTimeoutMs: 20,
      retry: { sleep },
      download: (async (m, _type, _options, ctx) => {
        await ctx!.reuploadRequest(m);
        return Buffer.from('photo');
      }) as typeof import('@whiskeysockets/baileys').downloadMediaMessage,
    }).catch((err: Error) => err);
    await vi.advanceTimersByTimeAsync(20);
    expect((await done as Error).message).toContain('media has expired');
    expect(sleep).toHaveBeenCalledOnce();
    expect(updateMediaMessage).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('removes the recovery deadline after a successful real-library download', async () => {
  vi.useFakeTimers();
  try {
    const { extract } = setup(async (m) => {
      m.message!.imageMessage!.directPath = '/new';
      return m;
    });
    expect((await extract())?.buffer.toString()).toBe('photo');
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
