import type Database from 'better-sqlite3';
import type { MessageRelayOptions, proto, WAMessageKey, WASocket } from '@whiskeysockets/baileys';
import { backoffDelayMs } from '../util/backoff.ts';

type ReactionLogger = {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
};

/** The slice of a Baileys WASocket this module needs; narrow so tests can fake it. */
export type ReactionSock = Pick<WASocket, 'relayMessage'> & { ws: { readonly isOpen: boolean } };

/**
 * Makes relayMessage resolve only once WhatsApp's server accepts the message,
 * and reject if it refuses. Baileys supports this but leaves it out of its
 * types, so tests/reactionAck.test.ts checks it against the real library.
 */
export const AWAIT_SERVER_ACK = { awaitServerAck: true } as MessageRelayOptions;

/**
 * `captured`: the media is on this machine's disk and queued.
 * `stored`: it has been uploaded to Immich and filed in its album.
 */
export type ReactionStage = 'captured' | 'stored';
export type ReactionEmojis = Partial<Record<ReactionStage, string>>;

interface DueReaction {
  messageId: string;
  key: WAMessageKey;
  stage: ReactionStage;
  attempts: number;
}

/**
 * Messages still owed a reaction. An upload can finish hours after capture,
 * after a restart, or while WhatsApp is disconnected, so the message key (which
 * a group reaction needs, sender included) stays on disk until WhatsApp has
 * accepted the last reaction.
 *
 * Which stage a message is at is read from the `synced` and `outbox` tables, so
 * both stores must be constructed first on the same connection.
 *
 * `next_try_at` is NULL while there is nothing to send until the upload
 * finishes. That keeps a long Immich outage cheap: the index skips those rows.
 */
export class ReactionStore {
  constructor(
    private readonly db: Database.Database,
    readonly emojis: ReactionEmojis,
    /** How long to keep trying to react to a message already stored in Immich. */
    private readonly retentionMs = 7 * 24 * 60 * 60_000,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reaction_queue (
        message_id  TEXT PRIMARY KEY,
        group_jid   TEXT NOT NULL,
        key_json    TEXT NOT NULL,
        attempts    INTEGER NOT NULL DEFAULT 0,
        next_try_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS reaction_queue_due ON reaction_queue (group_jid, next_try_at);
    `);
  }

  add(messageId: string, key: WAMessageKey, now: number): void {
    const { remoteJid, id, fromMe, participant } = key;
    this.db
      .prepare(
        'INSERT OR REPLACE INTO reaction_queue (message_id, group_jid, key_json, next_try_at) VALUES (?, ?, ?, ?)',
      )
      .run(
        messageId,
        remoteJid,
        JSON.stringify({ remoteJid, id, fromMe, participant }),
        this.emojis.captured ? now : null,
      );
  }

  /** How far a message has got, or null if the drain gave up on it. */
  stageOf(messageId: string): ReactionStage | null {
    if (this.db.prepare('SELECT 1 FROM synced WHERE message_id = ?').get(messageId)) return 'stored';
    if (this.db.prepare('SELECT 1 FROM outbox WHERE message_id = ?').get(messageId)) return 'captured';
    return null;
  }

  /**
   * The reaction in one of `groupJids` that has been due longest, so new
   * messages cannot keep a retry waiting. Finding a row with nothing to send
   * cleans up all of them at once: one commit each would block the process for
   * seconds when there are many.
   */
  next(now: number, groupJids: Iterable<string>): DueReaction | null {
    const longestDue = this.db.prepare(
      `SELECT r.message_id AS messageId, r.key_json AS keyJson, r.attempts, r.next_try_at AS dueAt,
              s.created_at AS storedAt,
              EXISTS (SELECT 1 FROM outbox o WHERE o.message_id = r.message_id) AS queued
         FROM reaction_queue r LEFT JOIN synced s ON s.message_id = r.message_id
        WHERE r.group_jid = ? AND r.next_try_at <= ?
        ORDER BY r.next_try_at, r.rowid LIMIT 1`,
    );
    let first: (DueReaction & { dueAt: number }) | null = null;
    let tidied = false;
    for (const jid of groupJids) {
      for (;;) {
        const row = longestDue.get(jid, now) as
          | {
              messageId: string;
              keyJson: string;
              attempts: number;
              dueAt: number;
              storedAt: number | null;
              queued: 0 | 1;
            }
          | undefined;
        if (!row) break;
        const { messageId, attempts, dueAt, storedAt } = row;
        const stage: ReactionStage = storedAt === null ? 'captured' : 'stored';
        const current = storedAt === null ? row.queued : storedAt >= now - this.retentionMs;
        if (this.emojis[stage] && current) {
          if (!first || dueAt < first.dueAt) {
            first = { messageId, key: JSON.parse(row.keyJson) as WAMessageKey, stage, attempts, dueAt };
          }
          break;
        }
        if (tidied) this.remove(messageId);
        else this.tidy(now);
        tidied = true;
      }
    }
    return first;
  }

  /** Nothing more to send until the upload finishes, unless it already has. */
  awaitStored(messageId: string, now: number): void {
    this.db
      .prepare(
        `UPDATE reaction_queue
            SET attempts = 0,
                next_try_at = CASE WHEN message_id IN (SELECT message_id FROM outbox) THEN NULL ELSE ? END
          WHERE message_id = ?`,
      )
      .run(now, messageId);
  }

  markStored(messageId: string, now: number): void {
    if (!this.emojis.stored) return this.remove(messageId);
    this.db
      .prepare('UPDATE reaction_queue SET attempts = 0, next_try_at = ? WHERE message_id = ?')
      .run(now, messageId);
  }

  defer(messageId: string, nextTryAt: number): void {
    this.db
      .prepare('UPDATE reaction_queue SET attempts = attempts + 1, next_try_at = ? WHERE message_id = ?')
      .run(nextTryAt, messageId);
  }

  /** A new connection is a fresh chance: failures on the old one say nothing about it. */
  resetBackoff(now: number): void {
    this.db
      .prepare('UPDATE reaction_queue SET attempts = 0, next_try_at = ? WHERE next_try_at > ?')
      .run(now, now);
  }

  remove(messageId: string): void {
    this.db.prepare('DELETE FROM reaction_queue WHERE message_id = ?').run(messageId);
  }

  /**
   * Scans the whole queue, so call it rarely. Forgets messages that can no
   * longer get a useful reaction: the drain gave up on them, or they were stored
   * and that is not shown, or was too long ago. Parks those that only wait for
   * their upload, and wakes any whose upload finished without markStored, as
   * when the process died between the two.
   */
  tidy(now: number): void {
    const storedSince = this.emojis.stored ? now - this.retentionMs : Infinity;
    this.db
      .prepare(
        `DELETE FROM reaction_queue
          WHERE message_id NOT IN (SELECT message_id FROM outbox)
            AND message_id NOT IN (SELECT message_id FROM synced WHERE created_at >= ?)`,
      )
      .run(storedSince);
    if (!this.emojis.captured) {
      this.db.exec(
        `UPDATE reaction_queue SET attempts = 0, next_try_at = NULL
          WHERE next_try_at IS NOT NULL AND message_id IN (SELECT message_id FROM outbox)`,
      );
    }
    this.db
      .prepare(
        `UPDATE reaction_queue SET next_try_at = ?
          WHERE next_try_at IS NULL AND message_id NOT IN (SELECT message_id FROM outbox)`,
      )
      .run(now);
  }
}

export interface ReactorDeps {
  store: ReactionStore;
  logger: ReactionLogger;
  /** How often to look for reactions whose retry time has come. */
  intervalMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
}

const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 60 * 60_000;
const TIDY_EVERY_MS = 60 * 60_000;

interface Link {
  readonly sock: ReactionSock;
  groupJids: ReadonlySet<string>;
  /** A worker is using this connection. */
  busy: boolean;
}

/**
 * Shows each message's progress as a WhatsApp reaction. WhatsApp keeps one
 * reaction per account and message, so `stored` replaces `captured`.
 *
 * One worker per connection sends every reaction, one at a time, and waits for
 * WhatsApp's server to accept each before the next. That keeps the two stages in
 * order and keeps a large backlog from turning into a burst.
 *
 * There is deliberately no timeout here. Baileys queues sends to a group behind
 * each other and cannot cancel one, so giving up on a slow send and starting
 * another would only pile them up. Baileys times out its own steps; if a send
 * still never settles, reactions resume on the next connection.
 *
 * Except for `track`, nothing here throws or rejects: a missing reaction must
 * not affect capture, upload or the process.
 */
export function createReactor(deps: ReactorDeps) {
  const { store } = deps;
  const { emojis } = store;
  const now = deps.now ?? Date.now;
  let link: Link | null = null;
  let scheduled = false;
  let stopped = false;
  let tidiedAt = 0;

  const warn = (err: unknown, message: string, extra: object = {}): void =>
    deps.logger.warn({ ...extra, err: err instanceof Error ? err.message : String(err) }, message);

  function attempt(work: () => void, failure: string): void {
    try {
      work();
    } catch (err) {
      warn(err, failure);
    }
  }

  async function run(): Promise<void> {
    const mine = link;
    if (!mine || mine.busy) return;
    mine.busy = true;
    try {
      // Checked again per message: the connection can drop or be replaced mid-pass.
      while (!stopped && link === mine && mine.sock.ws.isOpen) {
        const due = store.next(now(), mine.groupJids);
        if (!due) return;
        await send(mine, due);
      }
    } catch (err) {
      warn(err, 'reaction pass failed');
    } finally {
      mine.busy = false;
    }
  }

  async function send(on: Link, { messageId, key, stage, attempts }: DueReaction): Promise<void> {
    try {
      // relayMessage, not sendMessage: only this one can wait for the server's
      // answer. sendMessage resolves once the bytes are written to the socket.
      await on.sock.relayMessage(
        key.remoteJid!,
        { reactionMessage: { key, text: emojis[stage]!, senderTimestampMs: now() } },
        AWAIT_SERVER_ACK,
      );
    } catch (err) {
      warn(err, 'reaction failed, will retry', { messageId, stage, attempts: attempts + 1 });
      // Taken over by a newer connection, or a later reaction is due by now.
      if (link !== on || store.stageOf(messageId) !== stage) return;
      const retryInMs = backoffDelayMs(attempts, {
        baseMs: RETRY_BASE_MS,
        maxMs: RETRY_MAX_MS,
        jitterRatio: 0.2,
      });
      store.defer(messageId, now() + retryInMs);
      return;
    }
    deps.logger.info({ messageId, stage }, 'reaction sent');
    // The newer connection keeps its own account of this message.
    if (link !== on) return;
    if (stage === 'captured' && emojis.stored) store.awaitStored(messageId, now());
    else store.remove(messageId);
  }

  /** Look for work soon. Calls made before the worker gets its turn count as one. */
  function kick(): void {
    if (stopped || scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      void run();
    });
  }

  function tidy(): void {
    tidiedAt = now();
    attempt(() => store.tidy(tidiedAt), 'reaction queue cleanup failed');
  }

  const timer = setInterval(() => {
    if (now() - tidiedAt >= TIDY_EVERY_MS) tidy();
    kick();
  }, deps.intervalMs ?? 30_000);
  timer.unref();

  return {
    /** Remember a captured message. May throw; call it only once the media is safely queued. */
    track(messageId: string, key: WAMessageKey): void {
      store.add(messageId, key, now());
      kick();
    },
    /** The message is now in Immich. */
    stored(messageId: string): void {
      attempt(() => store.markStored(messageId, now()), 'could not record the finished upload for its reaction');
      kick();
    },
    /**
     * Start using a connection. Call only once its whitelist is resolved:
     * reactions are sent in `groupJids` and nowhere else, so a group taken off
     * the whitelist gets none, even for media captured before.
     */
    connect(sock: ReactionSock, groupJids: Iterable<string>): void {
      link = { sock, groupJids: new Set(groupJids), busy: false };
      attempt(() => store.resetBackoff(now()), 'reaction backoff reset failed');
      tidy();
      kick();
    },
    /** The whitelist of the connection in use changed, as after a group rename. */
    setGroups(sock: ReactionSock, groupJids: Iterable<string>): void {
      if (link?.sock !== sock) return;
      link.groupJids = new Set(groupJids);
      kick();
    },
    /**
     * The last word before Baileys encrypts a message. Looking up who to send to
     * takes time, and a member's device can ask for a reaction again much later;
     * by then its group may be off the whitelist, or `stored` may have replaced
     * it. Throws to cancel the send.
     */
    checkOutgoing({ reactionMessage }: proto.IMessage): void {
      if (!reactionMessage) return;
      const { remoteJid, id } = reactionMessage.key ?? {};
      if (!link?.groupJids.has(remoteJid ?? '')) throw new Error('the group is not on the whitelist');
      const onlyWhileQueued = reactionMessage.text === emojis.captured && emojis.captured !== emojis.stored;
      if (onlyWhileQueued && store.stageOf(`${remoteJid}:${id}`) !== 'captured') {
        throw new Error('the message is no longer queued');
      }
    },
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** Reactions are optional: when they cannot start, capture and upload still must. */
export function startReactions(
  db: Database.Database,
  emojis: ReactionEmojis,
  logger: ReactionLogger,
): ReturnType<typeof createReactor> | undefined {
  if (!emojis.captured && !emojis.stored) return undefined;
  try {
    return createReactor({ store: new ReactionStore(db, emojis), logger });
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'reactions are off: could not start them');
    return undefined;
  }
}
