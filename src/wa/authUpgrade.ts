import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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
 * convert what 6.x saved. Must run before Baileys opens the directory. If
 * interrupted, the next call continues.
 */
export async function prepareAuthDir(authDir: string): Promise<{ upgraded: boolean; damaged: number }> {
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
 * Rename damaged files to `.damaged` and return how many there were. A crash or
 * power loss can leave half a file. 6.x treated one as missing; 7.x fails on it
 * every time, while it replaces a missing one.
 *
 * `creds.json`, also if it is JSON but not credentials, only if its backup is
 * good: the next save would replace that with the damaged file. Otherwise it
 * stays, because an error is better than silently starting over as an unpaired
 * device.
 */
async function setAsideDamaged(authDir: string): Promise<number> {
  let damaged = 0;
  for (const name of await readdir(authDir)) {
    if (!/\.json(\.bak)?$/.test(name) || name === 'creds.json.bak') continue;
    const path = join(authDir, name);
    const content = await readJson(path);
    if (name === 'creds.json') {
      if (isCreds(content) || !isCreds(await readJson(`${path}.bak`))) continue;
    } else if (content !== undefined) continue;
    await rename(path, `${path}.damaged`);
    damaged++;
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
    const creds = await readJson(join(authDir, name));
    if (creds === undefined) continue;
    if (!isCreds(creds)) throw new Error(`${name} holds no credentials`);
    return;
  }
}

/**
 * Take away other users' access to login data that already exists. Baileys keeps
 * the previous version of a file as `.bak` with its old permissions, so new
 * files being private is not enough.
 */
export async function restrictAccess(authDir: string): Promise<void> {
  if (!existsSync(authDir)) return;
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

function isCreds(value: unknown): boolean {
  const { noiseKey, signedIdentityKey, signedPreKey } = (value ?? {}) as Record<string, unknown>;
  return Boolean(noiseKey && signedIdentityKey && signedPreKey);
}

/** The content of a file, or undefined if it is missing or not JSON. */
async function readJson(path: string): Promise<unknown> {
  if (!existsSync(path)) return undefined;
  const text = await readFile(path, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
