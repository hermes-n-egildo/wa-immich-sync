import type Database from 'better-sqlite3';
import {
  generateMessageIDV2,
  getBinaryNodeChild,
  type BinaryNode,
  type proto,
  type WAMessageKey,
  type WASocket,
} from '@whiskeysockets/baileys';
import { backoffDelayMs } from '../util/backoff.ts';
import { openDb } from './db.ts';

type ReactionLogger = {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
};

/** The slice of a Baileys WASocket this module needs; narrow so tests can fake it. */
export type ReactionSock = Pick<WASocket, 'relayMessage'> & {
  ws: Pick<WASocket['ws'], 'isOpen' | 'on' | 'off'>;
};

const ACK_EVENT = 'CB:ack,class:message';

/**
 * Send a message and resolve once WhatsApp's server accepts it; reject if it
 * refuses or does not answer in time. relayMessage alone resolves when the bytes
 * are written. Its `awaitServerAck` option is not used because Baileys then holds
 * the group's send lock while waiting, and a member's resend request that needs
 * the lock would keep every message queued behind it from arriving.
 */
export async function relayAndConfirm(
  sock: ReactionSock,
  jid: string,
  message: proto.IMessage,
  timeoutMs = 60_000,
): Promise<void> {
  const messageId = generateMessageIDV2();
  let onAck!: (ack: BinaryNode) => void;
  let giveUp!: () => void;
  const answer = new Promise<void>((resolve, reject) => {
    onAck = (ack) => {
      if (ack.attrs.id !== messageId) return;
      const refusal = getBinaryNodeChild(ack, 'error');
      if (!ack.attrs.error && !refusal) return resolve();
      reject(new Error(`WhatsApp refused the message (${ack.attrs.error ?? refusal?.attrs.code ?? 'no code'})`));
    };
    giveUp = () => reject(new Error('WhatsApp did not confirm the message'));
  });
  answer.catch(() => {}); // it can fail while relayMessage is still busy
  let timer: NodeJS.Timeout | undefined;
  sock.ws.on(ACK_EVENT, onAck);
  try {
    await sock.relayMessage(jid, message, { messageId });
    timer = setTimeout(giveUp, timeoutMs);
    timer.unref();
    await answer;
  } finally {
    clearTimeout(timer);
    sock.ws.off(ACK_EVENT, onAck);
  }
}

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
 * accepted the last reaction. Without a `stored` emoji that is `captured`, which
 * then stays owed after the upload too.
 *
 * Which stage a message is at is read from the `synced` and `outbox` tables, so
 * both stores must be constructed first on the same database.
 *
 * `next_try_at` is NULL while there is nothing to send until the upload
 * finishes. That keeps a long Immich outage cheap: the index skips those rows.
 */
export class ReactionStore {
  constructor(
    private readonly db: Database.Database,
    readonly emojis: ReactionEmojis,
    /** How long to keep trying each reaction, from the capture or the upload it shows. */
    private readonly retentionMs = 7 * 24 * 60 * 60_000,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reaction_queue (
        message_id  TEXT PRIMARY KEY,
        group_jid   TEXT NOT NULL,
        key_json    TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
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
        `INSERT OR REPLACE INTO reaction_queue (message_id, group_jid, key_json, created_at, next_try_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        messageId,
        remoteJid,
        JSON.stringify({ remoteJid, id, fromMe, participant }),
        now,
        this.emojis.captured ? now : null,
      );
  }

  /** The upload has finished, so `stored` is shown in place of `captured`. */
  showsStored(messageId: string): boolean {
    if (!this.emojis.stored) return false;
    return this.db.prepare('SELECT 1 FROM synced WHERE message_id = ?').get(messageId) !== undefined;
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
              r.created_at AS capturedAt, s.created_at AS storedAt, o.message_id AS queued
         FROM reaction_queue r
         LEFT JOIN synced s ON s.message_id = r.message_id
         LEFT JOIN outbox o ON o.message_id = r.message_id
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
              capturedAt: number;
              storedAt: number | null;
              queued: string | null;
            }
          | undefined;
        if (!row) break;
        const { messageId, attempts, dueAt, storedAt } = row;
        const stage: ReactionStage = storedAt !== null && this.emojis.stored ? 'stored' : 'captured';
        const reachedAt = stage === 'stored' ? storedAt! : row.capturedAt;
        const dropped = storedAt === null && row.queued === null;
        if (this.emojis[stage] && !dropped && reachedAt >= now - this.retentionMs) {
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
    if (!this.emojis.stored) return; // captured may still be owed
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
   * longer get a useful reaction: the drain gave up on them, or they were
   * uploaded and their last reaction is too late. Parks those that only wait for
   * their upload, because captured is not shown or is too late, or forgets them
   * if stored is not shown either. Wakes any whose upload finished without
   * markStored, as when the process died between the two.
   *
   * `synced` holds every message ever copied, so look rows up in it one by one
   * by primary key: a plain IN (SELECT ...) with a date would read all of it.
   */
  tidy(now: number): void {
    const oldest = now - this.retentionMs;
    const queued = 'SELECT 1 FROM outbox o WHERE o.message_id = reaction_queue.message_id';
    this.db
      .prepare(
        `DELETE FROM reaction_queue
          WHERE NOT EXISTS (${queued})
            AND NOT EXISTS (SELECT 1 FROM synced s
                             WHERE s.message_id = reaction_queue.message_id
                               AND ${this.emojis.stored ? 's' : 'reaction_queue'}.created_at >= ?)`,
      )
      .run(oldest);
    this.db
      .prepare(
        `UPDATE reaction_queue SET attempts = 0, next_try_at = NULL
          WHERE next_try_at IS NOT NULL AND created_at < ? AND EXISTS (${queued})`,
      )
      .run(this.emojis.captured ? oldest : Infinity);
    if (!this.emojis.stored) {
      this.db.prepare('DELETE FROM reaction_queue WHERE next_try_at IS NULL').run();
      return;
    }
    this.db
      .prepare(
        `UPDATE reaction_queue SET next_try_at = ?
          WHERE next_try_at IS NULL AND NOT EXISTS (${queued})`,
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
 * There is deliberately no timeout on the send itself. Baileys queues sends to a
 * group behind each other and cannot cancel one, so giving up on a slow send and
 * starting another would only pile them up. Baileys times out its own steps; if a
 * send still never settles, reactions resume on the next connection.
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
      await relayAndConfirm(on.sock, key.remoteJid!, {
        reactionMessage: { key, text: emojis[stage]!, senderTimestampMs: now() },
      });
    } catch (err) {
      warn(err, 'reaction failed, will retry', { messageId, stage, attempts: attempts + 1 });
      // Taken over by a newer connection, or a later reaction is due by now.
      if (link !== on || (stage === 'captured' && store.showsStored(messageId))) return;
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
     * The last change before Baileys encrypts a message. A member's device can
     * ask for a `captured` reaction again long after `stored` replaced it, and
     * would then show the old one, so it gets `stored` instead. Not cancelled:
     * that would also cancel the other messages the device asked for.
     */
    updateOutgoing(message: proto.IMessage): proto.IMessage {
      const { reactionMessage } = message;
      if (!reactionMessage || reactionMessage.text !== emojis.captured) return message;
      const { remoteJid, id } = reactionMessage.key ?? {};
      let outdated = false;
      attempt(() => {
        outdated = store.showsStored(`${remoteJid}:${id}`);
      }, 'could not check whether a reaction is out of date');
      return outdated ? { ...message, reactionMessage: { ...reactionMessage, text: emojis.stored } } : message;
    },
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/**
 * How long a reaction write may wait for another process that is writing to the
 * database. SQLite waits on the main thread, so the default of 5 s would stop
 * the whole daemon for that long.
 */
const BUSY_TIMEOUT_MS = 100;

/**
 * Reactions are optional: when they cannot start, capture and upload still must.
 * They get their own connection for the short timeout above. `close` it last.
 */
export function startReactions(
  dbPath: string,
  emojis: ReactionEmojis,
  logger: ReactionLogger,
): (ReturnType<typeof createReactor> & { close: () => void }) | undefined {
  if (!emojis.captured && !emojis.stored) return undefined;
  let db: Database.Database | undefined;
  try {
    db = openDb(dbPath, BUSY_TIMEOUT_MS);
    const opened = db;
    return { ...createReactor({ store: new ReactionStore(db, emojis), logger }), close: () => void opened.close() };
  } catch (err) {
    db?.close();
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'reactions are off: could not start them');
    return undefined;
  }
}
