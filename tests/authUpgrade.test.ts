import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import makeWASocket, {
  addTransactionCapability,
  BufferJSON,
  Curve,
  DEFAULT_CONNECTION_CONFIG,
  generateSignalPubKey,
  proto,
  useMultiFileAuthState,
  type AuthenticationCreds,
  type SignalKeyStore,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { prepareAuthDir, UPGRADE_MARKER } from '../src/wa/authUpgrade.ts';
import fixture from './fixtures/baileys6-sender-keys.json' with { type: 'json' };
import { silentWaServer } from './helpers/silentWaServer.ts';

const GROUP = '120363000000000000@g.us';
const LID_COPY = fixture.lid.fileName.replace(/--(\d+)--/, '--$1_1--');
const logger = pino({ level: 'silent' });

/** A group key Baileys can read, with a number to recognise it by. */
const keyNumber = (senderKeyId: number): string => {
  const key = JSON.parse(fixture.lid.content, BufferJSON.reviver) as Uint8Array;
  const [state] = JSON.parse(Buffer.from(key).toString());
  return JSON.stringify(Buffer.from(JSON.stringify([{ ...state, senderKeyId }])), BufferJSON.replacer);
};
/** One we could have made ourselves, which has the private part too. */
const ownKeyNumber = (senderKeyId: number): string => {
  const [state] = JSON.parse(Buffer.from(JSON.parse(fixture.own.content, BufferJSON.reviver) as Uint8Array).toString());
  return JSON.stringify(Buffer.from(JSON.stringify([{ ...state, senderKeyId }])), BufferJSON.replacer);
};
/** Valid JSON around a record of which the end is missing. */
const CUT_SHORT = JSON.stringify(Buffer.from('[{"senderKeyId":1,"senderCh'), BufferJSON.replacer);
const numberOf = (key: unknown): number => JSON.parse(Buffer.from(key as Uint8Array).toString())[0].senderKeyId;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function authDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'auth-upgrade-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

function repository(state: { creds: AuthenticationCreds; keys: SignalKeyStore }) {
  const keys = addTransactionCapability(state.keys, logger, DEFAULT_CONNECTION_CONFIG.transactionOpts);
  return DEFAULT_CONNECTION_CONFIG.makeSignalRepository({ creds: state.creds, keys }, logger);
}

/** Real Baileys 7 decryption of a message queued before the upgrade. */
async function decryptQueued(dir: string, authorJid: string, ciphertext: string): Promise<string> {
  const { state } = await useMultiFileAuthState(dir);
  const plain = await repository(state).decryptGroupMessage({
    group: GROUP,
    authorJid,
    msg: Buffer.from(ciphertext, 'base64'),
  });
  return Buffer.from(plain).toString();
}

describe('received group keys', () => {
  it.each([
    { kind: 'LID', saved: fixture.lid, author: '900000000002:3@lid' },
    { kind: 'hosted LID', saved: fixture.hostedLid, author: '900000000004:99@hosted.lid' },
  ])('lets Baileys 7 decrypt a $kind message with a key saved by 6.7.23', async ({ saved, author }) => {
    const dir = authDir({ [saved.fileName]: saved.content });
    await expect(decryptQueued(dir, author, saved.queuedCiphertext)).rejects.toMatchObject({ code: 'NO_SESSION' });
    expect(await prepareAuthDir(dir)).toMatchObject({ upgraded: true });
    expect(await decryptQueued(dir, author, saved.queuedCiphertext)).toBe('queued photo');
  });

  it.each(['', '.bak'])('keeps the key 7.x already has (as "<key>%s")', async (suffix) => {
    const dir = authDir({ [fixture.lid.fileName]: keyNumber(1), [`${LID_COPY}${suffix}`]: keyNumber(2) });
    await prepareAuthDir(dir);
    const { state } = await useMultiFileAuthState(dir);
    const id = `${GROUP}::900000000002_1::3`;
    expect(numberOf((await state.keys.get('sender-key', [id]))[id])).toBe(2);
  });

  it('recovers from being interrupted halfway through a copy', async () => {
    const dir = authDir({
      [fixture.lid.fileName]: fixture.lid.content,
      [`${LID_COPY}.tmp`]: fixture.lid.content.slice(0, 40),
    });
    await prepareAuthDir(dir);
    expect(await decryptQueued(dir, '900000000002:3@lid', fixture.lid.queuedCiphertext)).toBe('queued photo');
    expect(existsSync(join(dir, `${LID_COPY}.tmp`))).toBe(false);
  });

  it.each([fixture.lid.content.slice(0, 40), CUT_SHORT])('accepts a new key from a sender whose saved key was damaged: %s', async (content) => {
    const author = '15550000002:1@s.whatsapp.net';
    const damaged = `sender-key-${GROUP}--15550000002--1.json`;
    const dir = authDir({ [damaged]: content });
    await prepareAuthDir(dir);
    expect(existsSync(join(dir, `${damaged}.damaged`))).toBe(true);

    const sender = repository((await useMultiFileAuthState(authDir())).state);
    const sent = await sender.encryptGroupMessage({ group: GROUP, meId: author, data: Buffer.from('new photo') });
    const receiver = repository((await useMultiFileAuthState(dir)).state);
    await receiver.processSenderKeyDistributionMessage({
      item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: sent.senderKeyDistributionMessage },
      authorJid: author,
    });
    const plain = await receiver.decryptGroupMessage({ group: GROUP, authorJid: author, msg: sent.ciphertext });
    expect(Buffer.from(plain).toString()).toBe('new photo');
  });

  it.each([
    { left: 'file', damaged: ['json'] },
    { left: 'backup', damaged: ['json.bak'] },
    { left: 'file and backup', damaged: ['json', 'json.bak'] },
  ])('uses the 6.x key when only a damaged 7.x $left exists', async ({ damaged }) => {
    const target = LID_COPY.replace(/json$/, '');
    const dir = authDir({
      [fixture.lid.fileName]: fixture.lid.content,
      ...Object.fromEntries(damaged.map((ext) => [target + ext, '{"a'])),
    });
    expect(await prepareAuthDir(dir)).toEqual({ upgraded: true, damaged: expect.toSatisfy((names) => names.length === damaged.length) });
    expect(await decryptQueued(dir, '900000000002:3@lid', fixture.lid.queuedCiphertext)).toBe('queued photo');
  });

  it.each(['{"a', 'null', CUT_SHORT])('keeps a good 7.x backup of a damaged key: %s', async (damaged) => {
    const dir = authDir({ [fixture.lid.fileName]: keyNumber(1), [LID_COPY]: damaged, [`${LID_COPY}.bak`]: keyNumber(2) });
    await prepareAuthDir(dir);
    const { state } = await useMultiFileAuthState(dir);
    const id = `${GROUP}::900000000002_1::3`;
    expect(numberOf((await state.keys.get('sender-key', [id]))[id])).toBe(2);
  });

  it.each<{ format: string; encode: (states: { senderChainKey: { seed: Uint8Array } }[]) => unknown }>([
    { format: 'byte arrays', encode: (states) => Buffer.from(JSON.stringify(states)) },
    { format: 'a list outside a buffer', encode: (states) => states },
  ])('keeps a group key saved as $format', async ({ encode }) => {
    const key = JSON.parse(fixture.lid.content, BufferJSON.reviver) as Uint8Array;
    const states = JSON.parse(Buffer.from(key).toString(), BufferJSON.reviver);
    const dir = authDir({ [UPGRADE_MARKER]: '', [LID_COPY]: JSON.stringify(encode(states), BufferJSON.replacer) });
    expect(await prepareAuthDir(dir)).toEqual({ upgraded: false, damaged: [] });
  });

  it('sets aside files damaged after the upgrade too', async () => {
    const dir = authDir({ [UPGRADE_MARKER]: '', 'session-1.0.json': '', 'session-2.0.json': '{"_sessions":{},"version":"v1"}' });
    expect(await prepareAuthDir(dir)).toEqual({ upgraded: false, damaged: ['session-1.0.json'] });
    expect(readdirSync(dir).sort()).toEqual([UPGRADE_MARKER, 'session-1.0.json.damaged', 'session-2.0.json']);
  });

  it.each<{ type: 'pre-key' | 'session' | 'lid-mapping'; damaged: string; good: unknown }>([
    { type: 'pre-key', damaged: 'null', good: Curve.generateKeyPair() },
    { type: 'pre-key', damaged: '{}', good: Curve.generateKeyPair() },
    { type: 'session', damaged: 'null', good: Buffer.from('session') },
    { type: 'session', damaged: '{}', good: Buffer.from('session') },
    { type: 'session', damaged: '1', good: Buffer.from('session') },
    { type: 'lid-mapping', damaged: '{}', good: '900000000002' },
  ])('uses and keeps the good backup of a $type that is $damaged', async ({ type, damaged, good }) => {
    const text = JSON.stringify(good, BufferJSON.replacer);
    const dir = authDir({ [UPGRADE_MARKER]: '', [`${type}-1.json`]: damaged, [`${type}-1.json.bak`]: text });
    expect(await prepareAuthDir(dir)).toEqual({ upgraded: false, damaged: [`${type}-1.json`] });
    const { state } = await useMultiFileAuthState(dir);
    expect((await state.keys.get(type, ['1']))['1']).toEqual(JSON.parse(text, BufferJSON.reviver));
    await state.keys.set({ [type]: { 1: good } });
    expect(readFileSync(join(dir, `${type}-1.json`), 'utf8')).toBe(text);
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.bak'))) expect(readFileSync(join(dir, name), 'utf8')).toBe(text);
  });

  // Root can read everything.
  it.skipIf(process.getuid?.() === 0)('sets aside keys it may not read, and what would block saving new ones', async () => {
    const good = JSON.stringify(Buffer.from('session'), BufferJSON.replacer);
    const dir = authDir({
      [UPGRADE_MARKER]: '',
      'session-1.0.json': good,
      'session-1.0.json.bak': good,
      'session-2.0.json.tmp': good,
      [LID_COPY]: keyNumber(1),
      [`${LID_COPY}.bak`]: keyNumber(2),
    });
    const unreadable = ['session-1.0.json', 'session-2.0.json.tmp', LID_COPY].sort();
    for (const name of unreadable) chmodSync(join(dir, name), 0);
    const { damaged } = await prepareAuthDir(dir);
    expect(damaged.sort()).toEqual(unreadable);

    const { state } = await useMultiFileAuthState(dir);
    expect(await state.keys.get('session', ['1.0'])).toEqual({ '1.0': Buffer.from('session') });
    const id = `${GROUP}::900000000002_1::3`;
    expect(numberOf((await state.keys.get('sender-key', [id]))[id])).toBe(2);
    await state.keys.set({ session: { '2.0': Buffer.of(1) } });
    expect(await state.keys.get('session', ['2.0'])).toEqual({ '2.0': Buffer.of(1) });
  });

  it.each<{ left: string; files: Record<string, string>; used: number | undefined; damaged: string[] }>([
    { left: 'only a complete new file', files: { '.tmp': keyNumber(3) }, used: 3, damaged: [] },
    { left: 'a complete new file and damaged ones', files: { '': '{"a', '.bak': 'null', '.tmp': keyNumber(3) }, used: 3, damaged: ['', '.bak'] },
    { left: 'half a new file', files: { '.tmp': keyNumber(3).slice(0, 40) }, used: undefined, damaged: ['.tmp'] },
    { left: 'a new file and the old one', files: { '': keyNumber(1), '.tmp': keyNumber(3) }, used: 1, damaged: ['.tmp'] },
    { left: 'a new file and the backup', files: { '.bak': keyNumber(2), '.tmp': keyNumber(3) }, used: 2, damaged: ['.tmp'] },
    { left: 'our own key only as a new file and the backup', files: { '.bak': ownKeyNumber(2), '.tmp': ownKeyNumber(3) }, used: 3, damaged: ['.bak'] },
    { left: 'our own key only as the backup', files: { '.bak': ownKeyNumber(2) }, used: undefined, damaged: ['.bak'] },
    { left: 'our own key and its backup', files: { '': ownKeyNumber(1), '.bak': ownKeyNumber(2) }, used: 1, damaged: [] },
  ])('uses the right group key when a save left $left', async ({ files, used, damaged }) => {
    const dir = authDir({ [UPGRADE_MARKER]: '', ...Object.fromEntries(Object.entries(files).map(([ext, key]) => [LID_COPY + ext, key])) });
    expect((await prepareAuthDir(dir)).damaged.sort()).toEqual(damaged.map((ext) => LID_COPY + ext));
    const id = `${GROUP}::900000000002_1::3`;
    const { [id]: key } = await (await useMultiFileAuthState(dir)).state.keys.get('sender-key', [id]);
    expect(key && numberOf(key)).toBe(used);
  });

  it('keeps every kind of data Baileys saves', async () => {
    const dir = authDir({ [UPGRADE_MARKER]: '' });
    const { state } = await useMultiFileAuthState(dir);
    await state.keys.set({
      'pre-key': { 1: Curve.generateKeyPair() },
      session: { '1.0': Buffer.of(1) },
      'sender-key-memory': { [GROUP]: {} },
      'app-state-sync-key': { A: proto.Message.AppStateSyncKeyData.create({ keyData: Buffer.of(1) }) },
      'app-state-sync-version': { regular: { version: 1, hash: Buffer.alloc(128), indexValueMap: {} } },
      'lid-mapping': { 1: '2', '2_reverse': '1' },
      'device-list': { 1: ['0'] },
      tctoken: { '1@lid': { token: Buffer.of(1) } },
      'identity-key': { '1.0': Buffer.alloc(33) },
    });
    expect(await prepareAuthDir(dir)).toEqual({ upgraded: false, damaged: [] });
  });

  it('sets aside any other damaged file, but never creds.json', async () => {
    const dir = authDir({ 'session-1.0.json': '{"a', 'creds.json': '{"a' });
    await prepareAuthDir(dir);
    expect(readdirSync(dir).sort()).toEqual([UPGRADE_MARKER, 'creds.json', 'session-1.0.json.damaged'].sort());
  });
});

describe('our own group key', () => {
  it.each<{ when: string; files: Record<string, string> }>([
    { when: 'the key they already had is gone', files: { [UPGRADE_MARKER]: '' } },
    { when: '6.x had recorded them as already having it', files: { [fixture.own.fileName]: fixture.own.content } },
    {
      when: 'the key they already had was damaged later',
      files: { [UPGRADE_MARKER]: '', [`sender-key-${GROUP}--900000000001_1--2.json`]: '{"a' },
    },
    ...[Buffer.from('[]'), []].map((empty) => ({
      when: `the key they already had was replaced by an empty record (${JSON.stringify(empty)})`,
      files: {
        [UPGRADE_MARKER]: '',
        [`sender-key-${GROUP}--900000000001_1--2.json`]: JSON.stringify(empty, BufferJSON.replacer),
      },
    })),
  ])('reaches members when $when', async ({ files }) => {
    const me = { id: '15550000001:2@s.whatsapp.net', lid: '900000000001:2@lid' };
    const bobJid = '900000000002:3@lid';
    const memory = JSON.stringify({ [bobJid]: true });
    const dir = authDir({
      ...files,
      [`sender-key-memory-${GROUP}.json`]: memory,
      [`sender-key-memory-${GROUP}.json.bak`]: memory,
    });
    await prepareAuthDir(dir);

    const { state } = await useMultiFileAuthState(dir);
    state.creds.me = me;
    const server = await silentWaServer();
    cleanups.push(server.close);
    const sock = makeWASocket({
      waWebSocketUrl: server.url,
      auth: state,
      cachedGroupMetadata: async () =>
        ({
          id: GROUP,
          subject: 'g',
          owner: undefined,
          addressingMode: 'lid',
          participants: [{ id: me.lid }, { id: bobJid }],
        }) as never,
      logger,
    });
    cleanups.push(() => void sock.end(undefined));
    await expect.poll(() => sock.ws.isOpen, { timeout: 2_000 }).toBe(true);

    const bob = (await useMultiFileAuthState(authDir())).state;
    const preKey = Curve.generateKeyPair();
    await bob.keys.set({ 'pre-key': { 1: preKey } });
    await sock.signalRepository.injectE2ESession({
      jid: bobJid,
      session: {
        registrationId: bob.creds.registrationId,
        identityKey: generateSignalPubKey(bob.creds.signedIdentityKey.public),
        signedPreKey: {
          keyId: bob.creds.signedPreKey.keyId,
          publicKey: generateSignalPubKey(bob.creds.signedPreKey.keyPair.public),
          signature: bob.creds.signedPreKey.signature,
        },
        preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey.public) },
      },
    });

    const toDevice = vi.spyOn(sock.signalRepository, 'encryptMessage');
    const toGroup = vi.spyOn(sock.signalRepository, 'encryptGroupMessage');
    await sock.relayMessage(GROUP, { conversation: 'summary' }, { useCachedGroupMetadata: true });

    // What went out is enough for the member to read the message.
    expect(toDevice.mock.calls.map(([{ jid }]) => jid)).toEqual([bobJid]);
    const key = await toDevice.mock.results[0]!.value;
    const message = await toGroup.mock.results[0]!.value;
    const reader = repository(bob);
    const unpad = (data: Uint8Array) => proto.Message.decode(data.subarray(0, data.length - data.at(-1)!));
    const { senderKeyDistributionMessage } = unpad(
      await reader.decryptMessage({ jid: me.lid, type: key.type, ciphertext: key.ciphertext }),
    );
    await reader.processSenderKeyDistributionMessage({ item: senderKeyDistributionMessage!, authorJid: me.lid });
    const plain = await reader.decryptGroupMessage({ group: GROUP, authorJid: me.lid, msg: message.ciphertext });
    expect(unpad(plain).conversation).toBe('summary');
  });
});

describe('prepareAuthDir', () => {
  it('converts once, but removes the record of who has our group key every time', async () => {
    const dir = authDir({ [fixture.lid.fileName]: fixture.lid.content });
    for (const upgraded of [true, false]) {
      const memory = `sender-key-memory-${GROUP}.json`;
      for (const name of [memory, `${memory}.bak`]) writeFileSync(join(dir, name), '{}');
      expect(await prepareAuthDir(dir)).toEqual({ upgraded, damaged: [] });
      expect(readdirSync(dir).sort()).toEqual([UPGRADE_MARKER, fixture.lid.fileName, LID_COPY].sort());
    }
  });

  it('touches nothing else, and accepts a directory that does not exist yet', async () => {
    const files = { 'creds.json': '{}', 'session-1.0.json': '{"_sessions":{}}' };
    const dir = authDir(files);
    await prepareAuthDir(dir);
    expect(readdirSync(dir).sort()).toEqual([UPGRADE_MARKER, ...Object.keys(files)].sort());
    expect(await prepareAuthDir(join(dir, 'new'))).toMatchObject({ upgraded: true });
  });

  it('leaves no record of who has our group key when a later step fails', async () => {
    const groups = Array.from({ length: 20 }, (_, i) => `sender-key-memory-${i}@g.us.json`);
    const dir = authDir(Object.fromEntries([...groups, ...groups.map((n) => `${n}.bak`)].map((n) => [n, '{}'])));
    mkdirSync(join(dir, 'app-state.json'));
    mkdirSync(join(dir, 'session.json'));
    await expect(prepareAuthDir(dir)).rejects.toMatchObject({ code: 'EISDIR' });
    // No marker either, so the next start tries again.
    expect(readdirSync(dir).sort()).toEqual(['app-state.json', 'session.json']);
  });

  it('sets aside what an interrupted save of the credentials left', async () => {
    const dir = authDir({ 'creds.json': '{}', 'creds.json.tmp': '{"half' });
    expect((await prepareAuthDir(dir)).damaged).toEqual(['creds.json.tmp']);
    expect(readdirSync(dir).sort()).toEqual([UPGRADE_MARKER, 'creds.json', 'creds.json.tmp.damaged'].sort());
  });

  it('makes the copied keys durable before recording that the upgrade is complete', async () => {
    const dir = authDir({ [fixture.lid.fileName]: fixture.lid.content });
    const handle = await open(dir);
    const proto = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const seen: string[][] = [];
    const sync = vi.spyOn(proto, 'sync').mockImplementation(async function (this: FileHandle) {
      if ((await this.stat()).isDirectory()) seen.push(readdirSync(dir).sort());
    });
    cleanups.push(() => sync.mockRestore());
    await prepareAuthDir(dir);
    expect(seen).toEqual([[fixture.lid.fileName, LID_COPY].sort()]);
  });

  it.each([
    { code: 'EIO', fails: true },
    { code: 'ENOSPC', fails: true },
    { code: 'EINVAL', fails: false }, // what a mount without support for it answers
  ])('treats $code when making the copied keys durable as a failure: $fails', async ({ code, fails }) => {
    const dir = authDir({ [fixture.lid.fileName]: fixture.lid.content });
    const handle = await open(dir);
    const proto = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const sync = vi.spyOn(proto, 'sync').mockImplementation(async function (this: FileHandle) {
      if ((await this.stat()).isDirectory()) throw Object.assign(new Error(code), { code });
    });
    cleanups.push(() => sync.mockRestore());
    if (fails) await expect(prepareAuthDir(dir)).rejects.toMatchObject({ code });
    else await prepareAuthDir(dir);
    expect(existsSync(join(dir, UPGRADE_MARKER))).toBe(!fails);
    sync.mockRestore();
    expect(await prepareAuthDir(dir)).toMatchObject({ upgraded: fails });
  });

  // Root ignores directory permissions.
  it.skipIf(process.getuid?.() === 0)('fails when nothing can be saved, also after the upgrade', async () => {
    const dir = authDir();
    await prepareAuthDir(dir);
    chmodSync(dir, 0o555);
    await expect(prepareAuthDir(dir)).rejects.toMatchObject({ code: 'EACCES' });
    chmodSync(dir, 0o755);
    expect(await prepareAuthDir(dir)).toEqual({ upgraded: false, damaged: [] });
  });

  // Root ignores directory permissions.
  it.skipIf(process.getuid?.() === 0)('is retried after a failure', async () => {
    const dir = authDir({ [fixture.lid.fileName]: fixture.lid.content });
    chmodSync(dir, 0o555);
    await expect(prepareAuthDir(dir)).rejects.toMatchObject({ code: 'EACCES' });
    chmodSync(dir, 0o755);
    expect(await prepareAuthDir(dir)).toMatchObject({ upgraded: true });
    expect(existsSync(join(dir, LID_COPY))).toBe(true);
  });
});
