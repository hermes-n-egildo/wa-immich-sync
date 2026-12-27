import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Present once the upgrade is complete. Not `.json`, so Baileys ignores it. */
export const UPGRADE_MARKER = 'baileys-7-upgrade-done';

/** `sender-key-<group>--<user>--<device>.json`, as written by Baileys 6.x. */
const LEGACY_SENDER_KEY = /^(sender-key-.+@g\.us--\d+)--(\d+)\.json$/;

/** The device number WhatsApp reserves for hosted (business platform) devices. */
const HOSTED_DEVICE = '99';

/**
 * Prepare login data saved by Baileys 6.x for 7.x. Does its work once per
 * directory and returns whether it did. Must run before Baileys opens the
 * directory. If interrupted, the next call starts over.
 *
 * - Damaged files: 6.x wrote in place, so a crash could leave half a file, which
 *   it then treated as missing. 7.x fails on one every time, even when saving a
 *   replacement, so they are set aside as `.damaged`. Except `creds.json`: there,
 *   an error is better than silently starting over as an unpaired device.
 * - Received group keys: 6.x stored a sender's key under the bare user number,
 *   7.x looks for a suffix naming the kind of address. Without a copy under the
 *   new name, group media could not be decrypted until the sender shared a new
 *   key. The old name does not say which kind it was, so every candidate is
 *   written; names that do not apply are never looked up.
 * - Our own group key: 7.x creates a new one for LID groups, but would trust
 *   6.x's record that members already have it and not send it, leaving them
 *   unable to read our messages. Removing the record makes the next message
 *   carry the key.
 */
export async function upgradeAuthDir(authDir: string): Promise<boolean> {
  const marker = join(authDir, UPGRADE_MARKER);
  if (existsSync(marker)) return false;
  await mkdir(authDir, { recursive: true });

  const names = await readdir(authDir);
  // First, so that nothing failing below can leave these for 7.x to trust.
  // Includes `.bak` files, which it would otherwise restore.
  const isMemory = (name: string): boolean => name.startsWith('sender-key-memory-');
  for (const name of names.filter(isMemory)) await rm(join(authDir, name));

  for (const name of names) {
    const path = join(authDir, name);
    if (isMemory(name)) continue;
    if (!name.endsWith('.json') || name === 'creds.json') continue;
    const content = await readFile(path, 'utf8');
    if (!isJson(content)) {
      await rename(path, `${path}.damaged`);
      continue;
    }
    const [, prefix, device] = LEGACY_SENDER_KEY.exec(name) ?? [];
    if (!prefix || !device) continue;
    // Domain numbers from Baileys' WAJIDDomains: LID 1, HOSTED 128, HOSTED_LID 129.
    for (const domain of device === HOSTED_DEVICE ? [128, 129] : [1]) {
      await publish(join(authDir, `${prefix}_${domain}--${device}.json`), content);
    }
  }

  await writeFile(marker, '', { flush: true });
  return true;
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

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
