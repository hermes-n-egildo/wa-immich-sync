import { constants } from 'node:fs';
import { copyFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** `sender-key-<group>--<user>--<device>.json`, as written by Baileys 6.x. */
const LEGACY_SENDER_KEY = /^(sender-key-.+@g\.us--\d+)(--\d+\.json)$/;

/**
 * Make group keys saved by Baileys 6.x readable by 7.x, and return how many
 * were copied.
 *
 * 6.x stored a LID sender's key under the bare user number. 7.x looks for
 * `<user>_1`, so after an upgrade it could not decrypt group media until that
 * sender shared a new key. The old name does not say whether a user is a LID or
 * a phone number, so every key is copied: 7.x still reads the original for a
 * phone number, and a copy under a phone number is never looked up. A key 7.x
 * has already written is newer and is never overwritten.
 */
export async function copyLegacySenderKeys(authDir: string): Promise<number> {
  let copied = 0;
  // A missing directory just means the device has not been paired yet.
  for (const name of await readdir(authDir).catch(() => [])) {
    const match = LEGACY_SENDER_KEY.exec(name);
    if (!match) continue;
    try {
      await copyFile(join(authDir, name), join(authDir, `${match[1]}_1${match[2]}`), constants.COPYFILE_EXCL);
      copied += 1;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  return copied;
}
