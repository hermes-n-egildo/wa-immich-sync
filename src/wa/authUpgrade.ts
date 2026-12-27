import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  addTransactionCapability,
  AuthFileCorruptError,
  BufferJSON,
  DEFAULT_CONNECTION_CONFIG,
  initAuthCreds,
  jidDecode,
  type AuthenticationCreds,
  type KeyPair,
  type SignalKeyStore,
} from '@whiskeysockets/baileys';
import pino from 'pino';

/** Present once the upgrade is complete. Not `.json`, so Baileys ignores it. */
export const UPGRADE_MARKER = 'baileys-7-upgrade-done';

/** `sender-key-<group>--<user>--<device>.json`, as written by Baileys 6.x. */
const LEGACY_SENDER_KEY = /^(sender-key-.+@g\.us--\d+)--(\d+)\.json$/;

/** The device number WhatsApp reserves for hosted (business platform) devices. */
const HOSTED_DEVICE = '99';

/**
 * Get login data ready for Baileys 7: remove records it must not rely on, set
 * damaged files aside, and the first time convert what 6.x saved. Must run before
 * Baileys opens the directory, with no earlier connection still writing to it and
 * after recoverCreds. If interrupted or failed, the next call continues. Also fails
 * if nothing can be saved here, since a message is useless without its new keys.
 */
export async function prepareAuthDir(authDir: string): Promise<{ upgraded: boolean; damaged: string[] }> {
  await mkdir(authDir, { recursive: true, mode: 0o700 });
  await forgetWhoHasOurKeys(authDir);
  // Before copying, so that a damaged 7.x key cannot pass for a newer one.
  const damaged = await setAsideDamaged(authDir);
  const marker = join(authDir, UPGRADE_MARKER);
  const upgraded = !existsSync(marker);
  if (upgraded) {
    await copyReceivedKeys(authDir);
    await syncDir(authDir);
  }
  // Every time, to find out whether files can be created and replaced.
  await replaceFile(marker, 'The login data here is in the format of Baileys 7. Keep this file.\n');
  return { upgraded, damaged };
}

/**
 * Our own group keys: Baileys sends one only to members not on record as having
 * it. If the key is lost or damaged, or was saved by 6.x under a name 7.x does not
 * use, it creates a new one but still trusts the record, and members cannot read
 * our messages. Without the record, the next message carries the key; for members
 * who have it already, that changes nothing.
 */
async function forgetWhoHasOurKeys(authDir: string): Promise<void> {
  for (const name of await readdir(authDir)) {
    // Includes `.bak` files, which 7.x would otherwise restore.
    if (name.startsWith('sender-key-memory-')) await rm(join(authDir, name));
  }
}

/**
 * Rename damaged files to `.damaged` and return their names. A crash or
 * power loss can leave half a file. 6.x treated one as missing; 7.x fails on it
 * every time, while it replaces a missing one. One that is valid JSON but not a
 * key hides a good backup, and would replace it at the next save. One that may not
 * be read fails every time too. For the credentials, see recoverCreds.
 *
 * A `.tmp` is left by an interrupted save. Baileys never reads it, but it can be the
 * only copy of a key. Otherwise an older copy is the right one: the message with the
 * change was not confirmed yet, so it is sent again. Not so for our own group key,
 * where members refuse whatever is sent with a position they have seen.
 */
async function setAsideDamaged(authDir: string): Promise<string[]> {
  const names = new Set(await readdir(authDir));
  const damaged: string[] = [];
  const isSenderKey = await senderKeyCheck();
  const setAside = async (name: string): Promise<void> => {
    if (!names.has(name)) return;
    await rename(join(authDir, name), join(authDir, `${name}.damaged`));
    damaged.push(name);
  };
  const files = [...names].filter((name) => /\.json(\.bak|\.tmp)?$/.test(name));
  for (const file of new Set(files.map((name) => name.replace(/\.(bak|tmp)$/, '')))) {
    if (file === 'creds.json') {
      // Of no use by now, but another user's would make every save fail.
      await setAside(`${file}.tmp`);
      continue;
    }
    const readGood = async (name: string): Promise<unknown> => {
      const content = names.has(name) ? await readJson(join(authDir, name)).catch(unlessForbidden) : undefined;
      const good = file.startsWith('sender-key-') ? await isSenderKey(content) : isKeyData(file, content);
      return good ? content : undefined;
    };
    const current = await readGood(file);
    const backup = await readGood(`${file}.bak`);
    const useBackup = !current && !!backup && !(file.startsWith('sender-key-') && isOwnSenderKey(backup));
    if (!current) await setAside(file);
    if (!backup || (!current && !useBackup)) await setAside(`${file}.bak`);
    if (!current && !useBackup && (await readGood(`${file}.tmp`))) {
      await rename(join(authDir, `${file}.tmp`), join(authDir, file));
    } else {
      await setAside(`${file}.tmp`);
    }
  }
  return damaged;
}

/**
 * Set `creds.json` aside if there is something better: the next save would replace
 * its backup with the damaged file. Better means credentials when these are not, or
 * paired when these are not or may not be read, since pairing is never undone in
 * place. Otherwise it stays, because an error is better than silently starting over
 * as an unpaired device. Returns whether it was set aside or missing.
 * No save may be in progress.
 *
 * If paired ones are in `.tmp`, a save was interrupted just before the end, and this
 * finishes it: they are the newest. Baileys would ignore and overwrite that file, and
 * with older ones it could give out the same key numbers again.
 */
export async function recoverCreds(authDir: string): Promise<boolean> {
  const path = join(authDir, 'creds.json');
  let failure: unknown;
  const current = await readJson(path).catch((err: unknown) => {
    unlessForbidden((failure = err));
  });
  const readOther = (other: string): Promise<unknown> =>
    readJson(other).catch((err: unknown) => {
      failure ??= err;
    });
  const newest = await readOther(`${path}.tmp`);
  // Ones not paired yet are only of use if this was the very first save.
  const firstSave = !existsSync(path) && !existsSync(`${path}.bak`) && isCreds(newest);
  const unfinished = isPaired(newest) || firstSave;
  if (isPaired(current) && !unfinished) return false;
  const backup = unfinished ? undefined : await readOther(`${path}.bak`);
  const paired = unfinished || isPaired(backup);
  // A copy that cannot be read matters only if it may be the one that is needed.
  if (failure && !paired && !isCreds(current)) throw failure;
  if (!paired && (isCreds(current) || !isCreds(backup))) return false;
  if (existsSync(path)) await rename(path, `${path}.${isPaired(current) ? 'bak' : 'damaged'}`);
  // Without a creds.json, Baileys uses the backup itself.
  if (unfinished) await rename(`${path}.tmp`, path);
  return !isPaired(current);
}

/**
 * Before Baileys replaces these files: set damaged ones aside. It makes the current
 * file the backup without looking at it, and that can be the only good copy, which it
 * was using until now. Returns the names. No other save may be in progress.
 */
export async function protectBackups(authDir: string, files: string[]): Promise<string[]> {
  const damaged: string[] = [];
  for (const file of files) {
    const path = join(authDir, file);
    if (!existsSync(path)) continue;
    const content = await readJson(path).catch(unlessForbidden);
    const isGroupKey = file.startsWith('sender-key-') && !file.startsWith('sender-key-memory-');
    const good = isGroupKey ? await (await senderKeyCheck())(content) : file === 'creds.json' ? isCreds(content) : isKeyData(file, content);
    if (good) continue;
    await rename(path, `${path}.damaged`);
    damaged.push(file);
  }
  return damaged;
}

/**
 * Received group keys: 6.x stored a sender's key under the bare user number, 7.x
 * looks for a suffix naming the kind of address. Without a copy under the new
 * name, group media could not be decrypted until the sender shared a new key. The
 * old name does not say which kind it was, so every candidate is written; names
 * that do not apply are never looked up.
 */
async function copyReceivedKeys(authDir: string): Promise<void> {
  for (const name of await readdir(authDir)) {
    const [, prefix, device] = LEGACY_SENDER_KEY.exec(name) ?? [];
    if (!prefix || !device) continue;
    const content = await readFile(join(authDir, name), 'utf8');
    // Domain numbers from Baileys' WAJIDDomains: LID 1, HOSTED 128, HOSTED_LID 129.
    for (const domain of device === HOSTED_DEVICE ? [128, 129] : [1]) {
      await publish(join(authDir, `${prefix}_${domain}--${device}.json`), content);
    }
  }
}

/**
 * Throw if the saved credentials are readable but are not credentials. Baileys
 * would take `null` for a new installation and quietly ask to be paired again.
 * It reports unreadable ones itself, unless the backup is good.
 */
export async function assertUsableCreds(authDir: string): Promise<void> {
  for (const name of ['creds.json', 'creds.json.bak']) {
    const path = join(authDir, name);
    const creds = await readJson(path);
    if (creds === undefined) continue;
    if (!isCreds(creds)) throw new AuthFileCorruptError(path, undefined);
    return;
  }
}

/**
 * Write a key unless 7.x already has a newer one, which after an interrupted
 * write may exist only as `.bak`. The rename means a crash never leaves a
 * partial key behind; `.tmp` is the name Baileys itself uses and overwrites.
 */
async function publish(path: string, content: string): Promise<void> {
  if (existsSync(path) || existsSync(`${path}.bak`)) return;
  await replaceFile(path, content);
}

async function replaceFile(path: string, content: string): Promise<void> {
  await rm(`${path}.tmp`, { force: true });
  await writeFile(`${path}.tmp`, content, { flush: true, mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

/** Make renames survive a power loss before anything that relies on them. */
async function syncDir(dir: string): Promise<void> {
  const handle = await open(dir);
  try {
    await handle.sync();
  } catch (err) {
    // Not supported on every mount. Any other error means they may not be saved.
    if (!['EBADF', 'EINVAL', 'ENOSYS', 'ENOTSUP'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
  } finally {
    await handle.close();
  }
}

/** Whether these have the parts of the credentials that Baileys cannot connect without. */
function isCreds(value: unknown): boolean {
  const creds = (value ?? {}) as Partial<AuthenticationCreds>;
  const { noiseKey, signedIdentityKey, signedPreKey, registrationId, nextPreKeyId, firstUnuploadedPreKeyId, me } = creds;
  return (
    [noiseKey, signedIdentityKey, signedPreKey?.keyPair].every(isKeyPair) &&
    // Absent until paired; after that it is what Baileys logs in with.
    (!me || isDevice(me.id)) &&
    isBytes(signedPreKey?.signature, 64) &&
    [signedPreKey?.keyId, registrationId, nextPreKeyId, firstUnuploadedPreKeyId].every(Number.isInteger)
  );
}

/** Whether these are usable credentials of a paired device; pairing sets both parts. */
function isPaired(value: unknown): boolean {
  if (!isCreds(value)) return false;
  const { me, account } = value as Partial<AuthenticationCreds>;
  const { details, accountSignatureKey, accountSignature, deviceSignature } = account ?? {};
  // Saved as text or bytes, depending on the version.
  return !!me && [details, accountSignatureKey, accountSignature, deviceSignature].every((part) => !!part?.length);
}

/** Whether this is the address of a linked device: `<number>:<device>@<server>`. */
function isDevice(jid: unknown): boolean {
  const { user, device } = (typeof jid === 'string' && jidDecode(jid)) || {};
  return /^\d+$/.test(user ?? '') && Number.isInteger(device);
}

/** Whether the content of a file other than a group key can be what its name says. */
function isKeyData(name: string, content: unknown): boolean {
  if (name.startsWith('pre-key-')) return isKeyPair(content);
  if (name.startsWith('lid-mapping-')) return typeof content === 'string' && content !== '';
  if (typeof content !== 'object' || content === null) return false;
  // Bytes in 7.x, an object in 6.x. Baileys can end the process over anything else.
  return !name.startsWith('session-') || content instanceof Uint8Array || '_sessions' in content;
}

function isKeyPair(value: unknown): boolean {
  const { public: publicKey, private: privateKey } = (value ?? {}) as Partial<KeyPair>;
  return isBytes(publicKey, 32) && isBytes(privateKey, 32);
}

/**
 * Returns a check of whether Baileys can decode a saved group key. One it cannot,
 * it can neither use nor replace. The content has had several formats, so this asks
 * Baileys itself, by replacing the key with a made-up one in memory.
 */
async function senderKeyCheck(): Promise<(value: unknown) => Promise<boolean>> {
  const logger = pino({ level: 'silent' });
  let saved: unknown;
  const store = {
    get: async (type: string, [id]: string[]) => (type === 'sender-key' && saved ? { [id!]: saved } : {}),
    set: async () => {},
  } as SignalKeyStore;
  const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 });
  const signal = DEFAULT_CONNECTION_CONFIG.makeSignalRepository({ creds: initAuthCreds(), keys }, logger);
  const [group, sender] = ['1@g.us', '1@lid'];
  const { senderKeyDistributionMessage } = await signal.encryptGroupMessage({ group, meId: sender, data: Buffer.of(0) });
  const item = { groupId: group, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage };
  return async (value) => {
    // Baileys takes anything else for a missing key, even if the backup is good.
    if (!(value instanceof Uint8Array || Array.isArray(value))) return false;
    saved = value;
    return signal.processSenderKeyDistributionMessage({ item, authorJid: sender }).then(
      () => true,
      () => false,
    );
  };
}

/** Whether this is a group key we send with: only its owner has the private part. */
function isOwnSenderKey(key: unknown): boolean {
  const states = Array.isArray(key) ? key : JSON.parse(Buffer.from(key as Uint8Array).toString(), BufferJSON.reviver);
  return (states as { senderSigningKey?: { private?: Uint8Array } }[]).some(
    // Not always bytes yet: 6.x saved them in a form the reviver leaves alone.
    ({ senderSigningKey }) => Buffer.from(senderSigningKey?.private ?? []).length > 0,
  );
}

function isBytes(data: unknown, length: number): boolean {
  return data instanceof Uint8Array && data.length === length;
}

/** Treat a file we may not read as damaged; other errors, such as too many open files, may pass. */
function unlessForbidden(err: unknown): void {
  if ((err as NodeJS.ErrnoException).code !== 'EACCES') throw err;
}

/** The content of a file as Baileys reads it, or undefined if it is missing or damaged. */
async function readJson(path: string): Promise<unknown> {
  if (!existsSync(path)) return undefined;
  const text = await readFile(path, 'utf8');
  try {
    return JSON.parse(text, BufferJSON.reviver);
  } catch {
    return undefined;
  }
}
