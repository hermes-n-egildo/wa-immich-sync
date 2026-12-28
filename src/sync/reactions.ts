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

/** Queue rows cleaned up in one go. Small, because SQLite blocks the process meanwhile. */
const TIDY_ROWS = 500;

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
        target_id   TEXT NOT NULL DEFAULT 'default',
        message_id  TEXT PRIMARY KEY,
        group_jid   TEXT NOT NULL,
        key_json    TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        attempts    INTEGER NOT NULL DEFAULT 0,
        next_try_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS reaction_queue_due ON reaction_queue (group_jid, next_try_at);
    `);
    const columns = this.db.prepare('PRAGMA table_info(reaction_queue)').all() as { name: string }[];
    if (!columns.some((c) => c.name === 'target_id')) this.db.exec("ALTER TABLE reaction_queue ADD COLUMN target_id TEXT NOT NULL DEFAULT 'default'");
  }

  add(messageId: string, key: WAMessageKey, now: number, targetId = 'default'): void {
    const { remoteJid, id, fromMe, participant } = key;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO reaction_queue (message_id, group_jid, key_json, created_at, next_try_at, target_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        messageId,
        remoteJid,
        JSON.stringify({ remoteJid, id, fromMe, participant }),
        now,
        this.emojis.captured ? now : null,
        targetId,
      );
  }

  /** Retries follow the same original owner as the normal reaction worker. */
  captureTarget(messageId: string): string | undefined {
    return (this.db.prepare(`SELECT target_id FROM wa_capture_destinations WHERE message_id = ?
      UNION ALL SELECT target_id FROM reaction_queue WHERE message_id = ? LIMIT 1`).get(messageId, messageId) as { target_id: string } | undefined)?.target_id;
  }

  /** The upload has finished, so `stored` is shown in place of `captured`. */
  showsStored(messageId: string, targetId?: string): boolean {
    if (!this.emojis.stored) return false;
    return this.isStored(messageId, targetId);
  }

  /** Uploaded state is independent of which reaction emojis are configured. */
  isStored(messageId: string, targetId?: string): boolean {
    return this.db.prepare(`SELECT 1 FROM synced WHERE message_id = ? AND source = 'whatsapp'
      AND target_id = COALESCE(?, (SELECT target_id FROM reaction_queue WHERE message_id = ?), 'default')`).get(messageId, targetId ?? null, messageId) !== undefined;
  }

  hasPending(messageId: string, targetId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM outbox WHERE message_id = ? AND target_id = ? AND source = 'whatsapp'").get(messageId, targetId);
  }

  /**
   * The reaction in one of `groupJids` that has been due longest, so new
   * messages cannot keep a retry waiting. `tidied` means that it cleaned up some
   * rows with nothing to send instead: let other work go first, then ask again.
   */
  next(now: number, groupJids: Iterable<string>): DueReaction | 'tidied' | null {
    const longestDue = this.db.prepare(
      `SELECT r.rowid, r.message_id AS messageId, r.key_json AS keyJson, r.attempts, r.next_try_at AS dueAt,
              r.created_at AS capturedAt, s.created_at AS storedAt, o.message_id AS queued
         FROM reaction_queue r
         LEFT JOIN synced s ON s.message_id = r.message_id AND s.target_id = r.target_id AND s.source = 'whatsapp'
         LEFT JOIN outbox o ON o.message_id = r.message_id AND o.target_id = r.target_id AND o.source = 'whatsapp'
        WHERE r.group_jid = ? AND r.next_try_at <= ?
        ORDER BY r.next_try_at, r.rowid LIMIT 1`,
    );
    let first: (DueReaction & { dueAt: number }) | null = null;
    for (const jid of groupJids) {
      const row = longestDue.get(jid, now) as
        | {
            rowid: number;
            messageId: string;
            keyJson: string;
            attempts: number;
            dueAt: number;
            capturedAt: number;
            storedAt: number | null;
            queued: string | null;
          }
        | undefined;
      if (!row) continue;
      const { messageId, attempts, dueAt, storedAt } = row;
      const stage: ReactionStage = storedAt !== null && this.emojis.stored ? 'stored' : 'captured';
      const reachedAt = stage === 'stored' ? storedAt! : row.capturedAt;
      const dropped = storedAt === null && row.queued === null;
      if (!this.emojis[stage] || dropped || reachedAt < now - this.retentionMs) {
        // From this row on: one commit for each would be slow when there are many.
        this.tidy(now, row.rowid - 1);
        // Never offer the same row twice, or the caller would ask forever.
        if ((longestDue.get(jid, now) as typeof row)?.messageId === messageId) this.remove(messageId);
        return 'tidied';
      }
      if (!first || dueAt < first.dueAt) {
        first = { messageId, key: JSON.parse(row.keyJson) as WAMessageKey, stage, attempts, dueAt };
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
                next_try_at = CASE WHEN EXISTS (SELECT 1 FROM outbox o WHERE o.message_id = reaction_queue.message_id AND o.target_id = reaction_queue.target_id AND o.source = 'whatsapp') THEN NULL ELSE ? END
          WHERE message_id = ?`,
      )
      .run(now, messageId);
  }

  markStored(messageId: string, now: number, targetId = 'default'): void {
    if (!this.emojis.stored) return; // captured may still be owed
    this.db
      .prepare('UPDATE reaction_queue SET attempts = 0, next_try_at = ? WHERE message_id = ? AND target_id = ?')
      .run(now, messageId, targetId);
  }

  defer(messageId: string, nextTryAt: number): void {
    this.db
      .prepare('UPDATE reaction_queue SET attempts = attempts + 1, next_try_at = ? WHERE message_id = ?')
      .run(nextTryAt, messageId);
  }

  remove(messageId: string): void {
    this.db.prepare('DELETE FROM reaction_queue WHERE message_id = ?').run(messageId);
  }

  /**
   * Cleans up the first rows after rowid `after`. Returns where to go on, or null
   * at the end of the queue.
   *
   * Forgets messages that can no longer get a useful reaction: the drain gave up
   * on them, or they were uploaded and their last reaction is too late. Parks
   * those that only wait for their upload, because captured is not shown or is
   * too late, or forgets them if stored is not shown either. Wakes any whose
   * upload finished without markStored, as when the process died between the two.
   *
   * `synced` holds every message ever copied, so look rows up in it one by one
   * by primary key: a plain IN (SELECT ...) with a date would read all of it.
   *
   * `retryNow` makes failed reactions due at once.
   */
  tidy(now: number, after = 0, retryNow = false): number | null {
    const { last, count } = this.db
      .prepare(
        `SELECT MAX(id) AS last, COUNT(*) AS count
           FROM (SELECT rowid AS id FROM reaction_queue WHERE rowid > ? ORDER BY rowid LIMIT ?)`,
      )
      .get(after, TIDY_ROWS) as { last: number | null; count: number };
    if (last === null) return null;
    this.db.transaction(() => this.tidyRows(now, after, last, retryNow))();
    return count < TIDY_ROWS ? null : last;
  }

  private tidyRows(now: number, after: number, last: number, retryNow: boolean): void {
    const oldest = now - this.retentionMs;
    const these = 'reaction_queue.rowid > ? AND reaction_queue.rowid <= ?';
    const queued = "SELECT 1 FROM outbox o WHERE o.message_id = reaction_queue.message_id AND o.target_id = reaction_queue.target_id AND o.source = 'whatsapp'";
    if (retryNow) {
      this.db
        .prepare(`UPDATE reaction_queue SET attempts = 0, next_try_at = ? WHERE ${these} AND next_try_at > ?`)
        .run(now, after, last, now);
    }
    this.db
      .prepare(
        `DELETE FROM reaction_queue
          WHERE ${these} AND NOT EXISTS (${queued})
            AND NOT EXISTS (SELECT 1 FROM synced s
                             WHERE s.message_id = reaction_queue.message_id AND s.target_id = reaction_queue.target_id AND s.source = 'whatsapp'
                               AND ${this.emojis.stored ? 's' : 'reaction_queue'}.created_at >= ?)`,
      )
      .run(after, last, oldest);
    this.db
      .prepare(
        `UPDATE reaction_queue SET attempts = 0, next_try_at = NULL
          WHERE ${these} AND next_try_at IS NOT NULL AND created_at < ? AND EXISTS (${queued})`,
      )
      .run(after, last, this.emojis.captured ? oldest : Infinity);
    if (!this.emojis.stored) {
      this.db.prepare(`DELETE FROM reaction_queue WHERE ${these} AND next_try_at IS NULL`).run(after, last);
      return;
    }
    this.db
      .prepare(
        `UPDATE reaction_queue SET next_try_at = ?
          WHERE ${these} AND next_try_at IS NULL AND NOT EXISTS (${queued})`,
      )
      .run(now, after, last);
  }
}

export interface ReactorDeps {
  store: ReactionStore;
  targetForGroup?: (jid: string) => string | undefined;
  logger: ReactionLogger;
  /** How often to look for reactions whose retry time has come. */
  intervalMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
}

const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 60 * 60_000;
const TIDY_EVERY_MS = 60 * 60_000;

/** Let everything else that is waiting run first. */
const yieldToOthers = () => new Promise((resolve) => setImmediate(resolve));

interface Link {
  readonly sock: ReactionSock;
  groupJids: ReadonlySet<string>;
  /** A worker is using this connection, or it is being prepared for one. */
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
  let pausedUntil = 0;
  /** The last connection that finished receiving what it had missed. */
  let caughtUp: ReactionSock | null = null;
  /** The cleanup in progress. A new one takes over from it. */
  let cleanup: object | null = null;
  /** Reactions being sent for the first time, so not on request of a member's device. */
  const firstSends = new WeakSet<object>();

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
    if (!mine || mine.busy || caughtUp !== mine.sock) return;
    mine.busy = true;
    try {
      // Checked again per message: the connection can drop or be replaced mid-pass.
      while (!stopped && link === mine && mine.sock.ws.isOpen && now() >= pausedUntil) {
        const due = store.next(now(), mine.groupJids);
        if (!due) return;
        await (due === 'tidied' ? yieldToOthers() : send(mine, due));
      }
    } catch (err) {
      // Its result may not be on record, and then the same reaction is next again.
      pausedUntil = Math.max(pausedUntil, now() + RETRY_BASE_MS);
      warn(err, 'reaction pass failed');
    } finally {
      mine.busy = false;
    }
  }

  async function send(on: Link, { messageId, key, stage, attempts }: DueReaction): Promise<void> {
    const reactionMessage = { key, text: emojis[stage]!, senderTimestampMs: now() };
    firstSends.add(reactionMessage);
    try {
      await relayAndConfirm(on.sock, key.remoteJid!, { reactionMessage }).finally(() => firstSends.delete(reactionMessage));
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

  async function tidy(retryNow = false): Promise<void> {
    const mine = (cleanup = {});
    tidiedAt = now();
    try {
      for (let after: number | null = 0; after !== null && !stopped && cleanup === mine; await yieldToOthers()) {
        after = store.tidy(now(), after, retryNow);
      }
    } catch (err) {
      warn(err, 'reaction queue cleanup failed');
    }
  }

  const timer = setInterval(() => {
    if (now() - tidiedAt >= TIDY_EVERY_MS) void tidy();
    kick();
  }, deps.intervalMs ?? 30_000);
  timer.unref();

  return {
    /** Remember a captured message. May throw; call it only once the media is safely queued. */
    track(messageId: string, key: WAMessageKey, targetId = 'default'): void {
      store.add(messageId, key, now(), targetId);
      kick();
    },
    /** The message is now in Immich. */
    stored(messageId: string, targetId = 'default'): void {
      attempt(() => store.markStored(messageId, now(), targetId), 'could not record the finished upload for its reaction');
      kick();
    },
    /**
     * Start using a connection. Call only once its whitelist is resolved:
     * reactions are sent in `groupJids` and nowhere else, so a group taken off
     * the whitelist gets none, even for media captured before.
     */
    connect(sock: ReactionSock, groupJids: Iterable<string>): void {
      // A setup error can make whitelist handling repeat on the same socket.
      // Preserve its worker and backoff, including an outstanding server ACK.
      if (link?.sock === sock) {
        link.groupJids = new Set(groupJids);
        kick();
        return;
      }
      const mine: Link = { sock, groupJids: new Set(groupJids), busy: true };
      link = mine;
      // A new connection is a fresh chance: failures on the old one say nothing about
      // it. Send nothing until that is done, or it would undo new failures as well.
      // It may also find finished uploads.
      void tidy(true).then(() => {
        mine.busy = false;
        kick();
      });
    },
    /**
     * This connection has received what it had missed. Nothing is sent before that,
     * because it could hold up photos: see `onCaughtUp` in the WhatsApp client. Can
     * come before or after `connect`.
     */
    caughtUp(sock: ReactionSock): void {
      caughtUp = sock;
      kick();
    },
    /**
     * The login data could not be read or saved, which ends the connection. Sending
     * needs it too, so a reaction may be the cause: do not let it end one after another.
     */
    pause(): void {
      pausedUntil = now() + RETRY_MAX_MS;
      deps.logger.warn({ pauseMs: RETRY_MAX_MS }, 'pausing reactions: the login data could not be read or saved');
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
     * would then show the old one, so it gets `stored` instead. Not on the first
     * send: what was sent must match what is recorded, and `stored` follows. Not
     * in a group off the whitelist, where `stored` may never have been shown.
     * There, or if the database cannot tell, it gets an empty reaction: this may
     * clear one already shown, but never shows an obsolete captured stage.
     * Throwing instead would cancel the other messages in the device's retry batch.
     */
    updateOutgoing(message: proto.IMessage): proto.IMessage {
      const { reactionMessage } = message;
      if (!reactionMessage || reactionMessage.text !== emojis.captured || firstSends.has(reactionMessage)) return message;
      const { remoteJid, id } = reactionMessage.key ?? {};
      if (!remoteJid || !link?.sock.ws.isOpen) return message;
      let text: string | undefined = '';
      if (link.groupJids.has(remoteJid)) {
        attempt(() => {
          const messageId = `${remoteJid}:${id}`;
          const currentTarget = deps.targetForGroup?.(remoteJid);
          const targetId = store.captureTarget(messageId) ?? currentTarget;
          const stored = emojis.stored ? store.showsStored(messageId, targetId) : store.isStored(messageId, targetId);
          text = deps.targetForGroup && !currentTarget ? '' : stored ? emojis.stored ?? emojis.captured
            : !deps.targetForGroup || (targetId && store.hasPending(messageId, targetId)) ? emojis.captured : '';
        }, 'could not check whether a reaction is out of date');
      }
      return text === emojis.captured ? message : { ...message, reactionMessage: { ...reactionMessage, text } };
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
 * Size of SQLite's write-ahead log, in pages of 4 kB, from which a reaction write
 * moves it into the database file. That waits for the disk. The other connection
 * does it from 1,000 pages, so normally it never comes to this.
 */
const CHECKPOINT_PAGES = 10_000;

/**
 * Reactions are optional: when they cannot start, capture and upload still must.
 * They get their own connection, which waits as little as possible: for other
 * processes as above, and for the disk only when SQLite needs that to keep the
 * file intact. So a power cut can lose the latest reactions, but never media: the
 * other connection still waits until each of its own writes is on the disk.
 */
export function startReactions(
  dbPath: string,
  emojis: ReactionEmojis,
  logger: ReactionLogger,
  targetForGroup?: (jid: string) => string | undefined,
): (ReturnType<typeof createReactor> & { close: () => void }) | undefined {
  if (!emojis.captured && !emojis.stored) return undefined;
  let db: Database.Database | undefined;
  try {
    db = openDb(dbPath, BUSY_TIMEOUT_MS);
    db.pragma('synchronous = NORMAL');
    db.pragma(`wal_autocheckpoint = ${CHECKPOINT_PAGES}`);
    const opened = db;
    return { ...createReactor({ store: new ReactionStore(db, emojis), logger, targetForGroup }), close: () => void opened.close() };
  } catch (err) {
    db?.close();
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'reactions are off: could not start them');
    return undefined;
  }
}
