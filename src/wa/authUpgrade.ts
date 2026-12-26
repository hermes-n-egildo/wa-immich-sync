import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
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
  for (const name of names) {
    const [, prefix, device] = LEGACY_SENDER_KEY.exec(name) ?? [];
    if (!prefix || !device) continue;
    const content = await readFile(join(authDir, name), 'utf8');
    // 6.x ignored a damaged file; 7.x fails on one, so do not spread it.
    if (!isJson(content)) continue;
    // Domain numbers from Baileys' WAJIDDomains: LID 1, HOSTED 128, HOSTED_LID 129.
    for (const domain of device === HOSTED_DEVICE ? [128, 129] : [1]) {
      await publish(join(authDir, `${prefix}_${domain}--${device}.json`), content);
    }
  }

  // Includes `.bak` files, which 7.x would otherwise restore.
  for (const name of names) {
    if (name.startsWith('sender-key-memory-')) await rm(join(authDir, name), { force: true });
  }

  await writeFile(marker, '', { flush: true });
  return true;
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
