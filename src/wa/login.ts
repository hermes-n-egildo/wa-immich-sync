import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { useSqliteAuthState, type AuthenticationState } from '@whiskeysockets/baileys';
import type Database from 'better-sqlite3';
import type { Logger } from '../logger.ts';
import { openDb } from '../sync/db.ts';
import { makeDirPrivate } from '../util/access.ts';

export interface Login {
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  /** After this nothing more can be saved through this login. */
  close: () => void;
}

/**
 * Open the WhatsApp login data, which is empty before pairing. If it cannot be read
 * or saved this throws, because starting over would silently unpair the device.
 */
export async function openLogin(authDir: string, logger: Logger): Promise<Login> {
  const path = join(authDir, 'auth.db');
  let database: Database.Database | undefined;
  try {
    database = openDb(path);
    const { state, saveCreds, close } = await useSqliteAuthState({ dbPath: path, database });
    // Baileys has just lowered this. WhatsApp does not send a message again once it
    // is confirmed, so the keys that came with it must survive a power loss.
    database.pragma('synchronous = FULL');
    // Fail now if nothing can be saved, while WhatsApp still keeps the messages.
    await saveCreds();
    if (!makeDirPrivate(authDir)) {
      logger.warn({ authDir }, 'other users may be able to access the login data; the user this runs as must own it');
    }
    if (!state.creds.me && existsSync(join(authDir, 'creds.json'))) {
      logger.warn(
        { authDir },
        'the login data of the earlier version cannot be used and is left as it is; pair again (see "Upgrading" in the README)',
      );
    }
    return { state, saveCreds, close };
  } catch (err) {
    database?.close();
    // Not the original message, which could quote part of the login secrets.
    const { code, name } = err as NodeJS.ErrnoException;
    throw new Error(`cannot open the WhatsApp login data in ${path} (${code ?? name})`);
  }
}
