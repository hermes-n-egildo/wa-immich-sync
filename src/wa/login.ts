import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { useSqliteAuthState, type AuthenticationState, type SignalDataTypeMap, type SignalKeyStore } from '@whiskeysockets/baileys';
import Database from 'better-sqlite3';
import type { Logger } from '../logger.ts';
import { openDb } from '../sync/db.ts';
import { databaseFiles, makeDirPrivate } from '../util/access.ts';

export interface Login {
  state: AuthenticationState;
  saveCreds: () => void;
}

/** Stops the login in use from saving, per database. */
const retire = new Map<string, () => void>();

/**
 * Open the WhatsApp login data, which is empty before pairing. If it cannot be read
 * or saved this throws, because starting over would silently unpair the device. If
 * that happens later, `onFailure` is called once and the connection must end.
 *
 * Only the login opened last can save, so that a previous connection cannot replace
 * newer keys. What it still saves is ignored rather than refused: it may be working
 * on messages that WhatsApp will not send again, and would drop them on an error.
 */
export async function openLogin(authDir: string, logger: Logger, onFailure: () => void): Promise<Login> {
  const path = join(authDir, 'auth.db');
  retire.get(path)?.();
  const isNew = !existsSync(path);
  let database: Database.Database | undefined;
  try {
    database = openDb(path);
    // Baileys would take a file without credentials, such as an empty one, for a new
    // installation. There are always some, because they are saved below.
    if (!isNew && !database.prepare('SELECT 1 FROM creds').get()) {
      throw Object.assign(new Error(), { code: 'NO_CREDENTIALS' });
    }
    const { state, saveCreds } = await useSqliteAuthState({ dbPath: path, database });
    // Baileys has just lowered this. WhatsApp does not send a message again once it
    // is confirmed, so the keys that came with it must survive a power loss.
    database.pragma('synchronous = FULL');
    if (!makeDirPrivate(authDir)) {
      logger.warn({ authDir }, 'other users may be able to access the login data; the user this runs as must own it');
    }
    await skipLostPreKeys(state, logger);
    // Fail now if nothing can be saved, while WhatsApp still keeps the messages.
    await saveCreds();
    if (!state.creds.me && existsSync(join(authDir, 'creds.json'))) {
      logger.warn(
        { authDir },
        'the login data of the earlier version cannot be used and is kept for going back; pair again (see "Upgrading" in the README)',
      );
    }

    let retired = false;
    retire.set(path, () => {
      retired = true;
    });
    let failed = false;
    const fail = (err: unknown): Error => {
      const error = withoutSecrets(`cannot read or save the WhatsApp login data in ${path}`, err);
      if (!failed) {
        failed = true;
        logger.error({ err: error.message }, 'disconnecting from WhatsApp until its login data can be read and saved');
        onFailure();
      }
      return error;
    };
    const save = async (work: () => unknown): Promise<void> => {
      if (retired) return;
      try {
        await work();
      } catch (err) {
        throw fail(err);
      }
    };
    const { keys } = state;
    return {
      state: {
        creds: state.creds,
        keys: {
          get: (type, ids) =>
            readKeys(keys, type, ids, logger).catch((err: unknown) => {
              throw fail(err);
            }),
          set: (data) => save(() => keys.set(data)),
          listIds: keys.listIds,
        },
      },
      // `save` has already reported it.
      saveCreds: () => void save(saveCreds).catch(() => {}),
    };
  } catch (err) {
    database?.close();
    // Otherwise the next attempt would take what is left for a damaged login.
    if (isNew) databaseFiles(path).forEach((file) => rmSync(file, { force: true }));
    throw withoutSecrets(`cannot open the WhatsApp login data in ${path}`, err);
  }
}

/**
 * A damaged key counts as missing: Baileys then asks for a new one. Its ID is not
 * logged, as it can be a phone number, nor the error, which could quote the key.
 */
async function readKeys<T extends keyof SignalDataTypeMap>(
  keys: SignalKeyStore,
  type: T,
  ids: string[],
  logger: Logger,
): Promise<{ [id: string]: SignalDataTypeMap[T] }> {
  const found = {};
  for (const id of ids) {
    try {
      Object.assign(found, await keys.get(type, [id]));
    } catch (err) {
      if (err instanceof Database.SqliteError) throw err;
      logger.error({ type }, 'ignoring a damaged WhatsApp key');
    }
  }
  return found;
}

/**
 * Baileys saves how many pre-keys it has made just before the keys themselves. If the
 * process stops in between, it would offer WhatsApp the missing ones, so make new ones.
 */
async function skipLostPreKeys({ creds, keys }: AuthenticationState, logger: Logger): Promise<void> {
  const ids: string[] = [];
  for (let id = creds.firstUnuploadedPreKeyId; id < creds.nextPreKeyId; id++) ids.push(String(id));
  const found = await readKeys(keys, 'pre-key', ids, logger);
  if (Object.keys(found).length < ids.length) creds.firstUnuploadedPreKeyId = creds.nextPreKeyId;
}

/** Leaves out the original message, which could quote part of the login secrets. */
function withoutSecrets(what: string, err: unknown): Error {
  const { code, name } = err as NodeJS.ErrnoException;
  return new Error(`${what} (${code ?? name})`);
}
