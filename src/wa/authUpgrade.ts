import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  addTransactionCapability,
  AuthFileCorruptError,
  BufferJSON,
  DEFAULT_CONNECTION_CONFIG,
  initAuthCreds,
  type AuthenticationCreds,
  type SignalKeyStore,
} from '@whiskeysockets/baileys';
import pino from 'pino';

/** Present once the upgrade is complete. Not `.json`, so Baileys ignores it. */
export const UPGRADE_MARKER = 'baileys-7-upgrade-done';

/** Present while an upgrade is past its first step but not complete. */
const FORGOTTEN_MARKER = 'baileys-7-upgrade-started';

/** `sender-key-<group>--<user>--<device>.json`, as written by Baileys 6.x. */
const LEGACY_SENDER_KEY = /^(sender-key-.+@g\.us--\d+)--(\d+)\.json$/;

/** The device number WhatsApp reserves for hosted (business platform) devices. */
const HOSTED_DEVICE = '99';

/**
 * Get login data ready for Baileys 7: set damaged files aside, and the first time
 * convert what 6.x saved. Must run before Baileys opens the directory, with no
 * earlier connection still writing to it. If interrupted, the next call continues.
 */
export async function prepareAuthDir(authDir: string): Promise<{ upgraded: boolean; damaged: string[] }> {
  await mkdir(authDir, { recursive: true });
  const marker = join(authDir, UPGRADE_MARKER);
  const upgraded = !existsSync(marker);
  // First, so that nothing failing below can leave these for 7.x to trust.
  if (upgraded) await forgetWhoHasOurKeys(authDir);
  // Before copying, so that a damaged 7.x key cannot pass for a newer one.
  const damaged = await setAsideDamaged(authDir);
  if (upgraded) {
    await copyReceivedKeys(authDir);
    await writeFile(marker, '', { flush: true });
    await rm(join(authDir, FORGOTTEN_MARKER));
  }
  return { upgraded, damaged };
}

/**
 * Whether the records described below are gone, so that Baileys may open the
 * directory even if the rest of the upgrade failed. Before that, 7.x could add
 * its own records, which the next attempt would delete.
 */
export function oldRecordsForgotten(authDir: string): boolean {
  return [FORGOTTEN_MARKER, UPGRADE_MARKER].some((name) => existsSync(join(authDir, name)));
}

/**
 * Our own group key: 7.x creates a new one for LID groups, but would trust 6.x's
 * record that members already have it and not send it, leaving them unable to
 * read our messages. Without the record, the next message carries the key.
 *
 * Marked as done on its own, because the daemon goes online even if a later step
 * fails, and the next attempt must not remove what 7.x has recorded by then.
 */
async function forgetWhoHasOurKeys(authDir: string): Promise<void> {
  const marker = join(authDir, FORGOTTEN_MARKER);
  if (existsSync(marker)) return;
  for (const name of await readdir(authDir)) {
    // Includes `.bak` files, which 7.x would otherwise restore.
    if (name.startsWith('sender-key-memory-')) await rm(join(authDir, name));
  }
  await writeFile(marker, '', { flush: true });
}

/**
 * Rename damaged files to `.damaged` and return their names. A crash or
 * power loss can leave half a file. 6.x treated one as missing; 7.x fails on it
 * every time, while it replaces a missing one. For the credentials, see
 * recoverCreds.
 *
 * If a group key was our own, 7.x creates a new one, but sends it only to
 * members not on record as having it. So that record goes too, and first: a
 * crash in between must not leave it behind. For someone else's key this only
 * sends ours once more.
 */
async function setAsideDamaged(authDir: string): Promise<string[]> {
  const damaged: string[] = [];
  const isSenderKey = await senderKeyCheck();
  for (const name of await readdir(authDir)) {
    if (!/\.json(\.bak)?$/.test(name) || name.startsWith('creds.json')) continue;
    const path = join(authDir, name);
    // Missing by now if it was a record removed below.
    if (!existsSync(path)) continue;
    const content = await readJson(path);
    const [, group] = /^sender-key-(?!memory-)(.+?)--/.exec(name) ?? [];
    if (group ? await isSenderKey(content) : content !== undefined) continue;
    if (group) {
      const record = join(authDir, `sender-key-memory-${group}.json`);
      for (const old of [record, `${record}.bak`]) await rm(old, { force: true });
    }
    await rename(path, `${path}.damaged`);
    damaged.push(name);
  }
  return damaged;
}

/**
 * Set `creds.json` aside if its backup is better: the next save would replace that
 * with the damaged file. Better means credentials when these are not, or paired
 * when these are not, since pairing is never undone in place. Otherwise it stays,
 * because an error is better than silently starting over as an unpaired device.
 * Returns whether it did. No save may be in progress.
 */
export async function recoverCreds(authDir: string): Promise<boolean> {
  const path = join(authDir, 'creds.json');
  if (!existsSync(path)) return false;
  const [current, backup] = [await readJson(path), await readJson(`${path}.bak`)];
  if (!isCreds(backup) || (isCreds(current) && (isPaired(current) || !isPaired(backup)))) return false;
  await rename(path, `${path}.damaged`);
  return true;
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
 * Create the directory if needed and take away other users' access to it and to
 * what it already holds. Baileys keeps the previous version of a file as `.bak`
 * with its old permissions, so new files being private is not enough. Neither is
 * the umask: a default ACL on a parent directory overrides it.
 */
export async function restrictAccess(authDir: string): Promise<void> {
  await mkdir(authDir, { recursive: true });
  for (const path of [authDir, ...(await readdir(authDir)).map((name) => join(authDir, name))]) {
    const { mode } = await stat(path);
    if (mode & 0o077) await chmod(path, mode & 0o700);
  }
}

/**
 * Write a key unless 7.x already has a newer one, which after an interrupted
 * write may exist only as `.bak`. The rename means a crash never leaves a
 * partial key behind; `.tmp` is the name Baileys itself uses and overwrites.
 */
async function publish(path: string, content: string): Promise<void> {
  if (existsSync(path) || existsSync(`${path}.bak`)) return;
  await writeFile(`${path}.tmp`, content, { flush: true });
  await rename(`${path}.tmp`, path);
}

/** Whether these are the parts of the credentials that Baileys cannot connect without. */
function isCreds(value: unknown): boolean {
  const { noiseKey, signedIdentityKey, signedPreKey, registrationId } = (value ?? {}) as Partial<AuthenticationCreds>;
  return (
    [noiseKey, signedIdentityKey, signedPreKey?.keyPair].every(
      (pair) => isBytes(pair?.public, 32) && isBytes(pair?.private, 32),
    ) &&
    isBytes(signedPreKey?.signature, 64) &&
    Number.isInteger(signedPreKey?.keyId) &&
    Number.isInteger(registrationId)
  );
}

/** Whether these credentials belong to a paired device; both parts are set by pairing. */
function isPaired(value: unknown): boolean {
  const { me, account } = (value ?? {}) as Partial<AuthenticationCreds>;
  return !!me?.id && !!account;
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

function isBytes(data: unknown, length: number): boolean {
  return data instanceof Uint8Array && data.length === length;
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
