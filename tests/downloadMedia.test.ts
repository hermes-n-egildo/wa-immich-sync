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

function setup(updateMediaMessage: (m: WAMessage) => Promise<WAMessage>, status = 410) {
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
    extractMedia(sock, m, config, 'Fam', { logger, retry: { sleep: async () => {} }, reuploadTimeoutMs: 20 });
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
  expect(fetched).toHaveBeenCalledTimes(4);
});
