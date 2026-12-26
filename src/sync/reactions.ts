import type Database from 'better-sqlite3';
import type { WAMessageKey } from '@whiskeysockets/baileys';

type ReactionLogger = {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
};

/** The slice of a Baileys WASocket this module needs; narrow so tests can fake it. */
export interface ReactionSock {
  sendMessage: (
    jid: string,
    content: { react: { text: string; key: WAMessageKey } },
  ) => Promise<unknown>;
}

export interface PendingReaction {
  messageId: string;
  key: WAMessageKey;
  attempts: number;
}

/**
 * Messages still owed a "stored in Immich" reaction. The upload can finish
 * hours after capture, after a restart, or while WhatsApp is disconnected, so
 * the message key (which a group reaction needs, sender included) is kept on
 * disk until the reaction is sent.
 *
 * Whether a message is ready is read from the `synced` and `outbox` tables, so
 * both stores must be constructed first on the same connection.
 */
export class PendingReactionStore {
  constructor(private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pending_reactions (
        message_id TEXT PRIMARY KEY,
        key_json   TEXT NOT NULL,
        attempts   INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  add(messageId: string, key: WAMessageKey): void {
    const { remoteJid, id, fromMe, participant } = key;
    this.db
      .prepare('INSERT OR REPLACE INTO pending_reactions (message_id, key_json) VALUES (?, ?)')
      .run(messageId, JSON.stringify({ remoteJid, id, fromMe, participant }));
  }

  /** Messages Immich has accepted; those with the fewest failed attempts first. */
  ready(limit: number): PendingReaction[] {
    const rows = this.db
      .prepare(
        `SELECT p.message_id, p.key_json, p.attempts
           FROM pending_reactions p JOIN synced s ON s.message_id = p.message_id
          ORDER BY p.attempts, s.created_at LIMIT ?`,
      )
      .all(limit) as { message_id: string; key_json: string; attempts: number }[];
    return rows.map((r) => ({
      messageId: r.message_id,
      key: JSON.parse(r.key_json) as WAMessageKey,
      attempts: r.attempts,
    }));
  }

  recordFailure(messageId: string): void {
    this.db
      .prepare('UPDATE pending_reactions SET attempts = attempts + 1 WHERE message_id = ?')
      .run(messageId);
  }

  remove(messageId: string): void {
    this.db.prepare('DELETE FROM pending_reactions WHERE message_id = ?').run(messageId);
  }

  /** Forget messages the drain gave up on: neither queued nor synced. */
  prune(): void {
    this.db.exec(`
      DELETE FROM pending_reactions
       WHERE message_id NOT IN (SELECT message_id FROM outbox)
         AND message_id NOT IN (SELECT message_id FROM synced)
    `);
  }
}

export interface SyncedReactorDeps {
  store: PendingReactionStore;
  emoji: string;
  /** The live socket, or null while WhatsApp is disconnected. */
  getSock: () => ReactionSock | null;
  logger: ReactionLogger;
  /** Reactions sent per pass. */
  batchSize?: number;
  /** Failures on an open connection before a reaction is given up on. */
  maxAttempts?: number;
  sendTimeoutMs?: number;
}

/** A send on a half-open socket can hang, and would block every later pass. */
async function withTimeout(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends the "stored in Immich" reaction for every message that is owed one.
 * WhatsApp keeps one reaction per account and message, so it replaces the
 * "captured" reaction. The returned function never rejects: a missing reaction
 * must not affect the upload or the process.
 */
export function createSyncedReactor(deps: SyncedReactorDeps): () => Promise<void> {
  const maxAttempts = deps.maxAttempts ?? 5;
  let running = false;

  return async function flush(): Promise<void> {
    if (running) return;
    running = true;
    try {
      deps.store.prune();
      for (const { messageId, key, attempts } of deps.store.ready(deps.batchSize ?? 20)) {
        // Re-read per message: the link can drop or be replaced mid-pass. An
        // offline pass costs no attempts, so an outage never loses a reaction.
        const sock = deps.getSock();
        if (!sock) return;
        try {
          await withTimeout(
            sock.sendMessage(key.remoteJid!, { react: { text: deps.emoji, key } }),
            deps.sendTimeoutMs ?? 30_000,
          );
          deps.store.remove(messageId);
        } catch (err) {
          const givingUp = attempts + 1 >= maxAttempts;
          if (givingUp) deps.store.remove(messageId);
          else deps.store.recordFailure(messageId);
          deps.logger.warn(
            { messageId, attempts: attempts + 1, givingUp, err: err instanceof Error ? err.message : String(err) },
            'synced reaction failed',
          );
        }
      }
    } catch (err) {
      deps.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'synced reaction pass failed',
      );
    } finally {
      running = false;
    }
  };
}
