import type Database from 'better-sqlite3';
import type { MessageRelayOptions, WAMessageKey, WASocket } from '@whiskeysockets/baileys';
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
 */
export class ReactionStore {
  constructor(private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reaction_queue (
        message_id    TEXT PRIMARY KEY,
        group_jid     TEXT NOT NULL,
        key_json      TEXT NOT NULL,
        captured_sent INTEGER NOT NULL DEFAULT 0,
        attempts      INTEGER NOT NULL DEFAULT 0,
        next_try_at   INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  add(messageId: string, key: WAMessageKey): void {
    const { remoteJid, id, fromMe, participant } = key;
    this.db
      .prepare(
        'INSERT OR REPLACE INTO reaction_queue (message_id, group_jid, key_json) VALUES (?, ?, ?)',
      )
      .run(messageId, remoteJid, JSON.stringify({ remoteJid, id, fromMe, participant }));
  }

  /** The next reaction to send in one of `groupJids`, oldest message first. */
  next(now: number, groupJids: Iterable<string>, emojis: ReactionEmojis): DueReaction | null {
    const row = this.db
      .prepare(
        `SELECT * FROM (
           SELECT r.rowid AS seq, r.*,
                  CASE WHEN s.message_id IS NOT NULL AND @stored THEN 'stored'
                       WHEN r.captured_sent = 0 AND @captured THEN 'captured'
                  END AS stage
             FROM reaction_queue r LEFT JOIN synced s ON s.message_id = r.message_id
            WHERE r.next_try_at <= @now
              AND r.group_jid IN (SELECT value FROM json_each(@groups))
         ) WHERE stage IS NOT NULL ORDER BY seq LIMIT 1`,
      )
      .get({
        now,
        groups: JSON.stringify([...groupJids]),
        stored: emojis.stored ? 1 : 0,
        captured: emojis.captured ? 1 : 0,
      }) as
      | { message_id: string; key_json: string; stage: ReactionStage; attempts: number }
      | undefined;
    return row
      ? {
          messageId: row.message_id,
          key: JSON.parse(row.key_json) as WAMessageKey,
          stage: row.stage,
          attempts: row.attempts,
        }
      : null;
  }

  markCapturedSent(messageId: string): void {
    this.db
      .prepare(
        'UPDATE reaction_queue SET captured_sent = 1, attempts = 0, next_try_at = 0 WHERE message_id = ?',
      )
      .run(messageId);
  }

  defer(messageId: string, nextTryAt: number): void {
    this.db
      .prepare('UPDATE reaction_queue SET attempts = attempts + 1, next_try_at = ? WHERE message_id = ?')
      .run(nextTryAt, messageId);
  }

  /** A new connection is a fresh chance: failures on the old one say nothing about it. */
  resetBackoff(): void {
    this.db.exec('UPDATE reaction_queue SET attempts = 0, next_try_at = 0 WHERE next_try_at > 0');
  }

  remove(messageId: string): void {
    this.db.prepare('DELETE FROM reaction_queue WHERE message_id = ?').run(messageId);
  }

  /**
   * Forget messages that can no longer get a useful reaction: the drain gave up
   * on them, or they were stored before `storedBefore` and WhatsApp has not
   * accepted a reaction since. A message still waiting for Immich is kept.
   */
  prune(storedBefore: number): void {
    this.db
      .prepare(
        `DELETE FROM reaction_queue
          WHERE message_id NOT IN (SELECT message_id FROM outbox)
            AND message_id NOT IN (SELECT message_id FROM synced WHERE created_at >= ?)`,
      )
      .run(storedBefore);
  }
}

export interface ReactorDeps {
  store: ReactionStore;
  emojis: ReactionEmojis;
  logger: ReactionLogger;
  /** How often to look for reactions whose retry time has come. */
  intervalMs?: number;
  /** Must exceed Baileys' own 60 s query timeout, which normally ends a send. */
  sendTimeoutMs?: number;
  /** How long to keep trying to react to a message already stored in Immich. */
  retentionMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
}

const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 60 * 60_000;

/** A send that never settles would block every later reaction. */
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
 * Shows each message's progress as a WhatsApp reaction. WhatsApp keeps one
 * reaction per account and message, so `stored` replaces `captured`.
 *
 * One worker sends every reaction, one at a time, and waits for WhatsApp's
 * server to accept each before the next. That keeps the two stages in order and
 * keeps a large backlog from turning into a burst. Nothing here throws or
 * rejects: a missing reaction must not affect capture, upload or the process.
 */
export function createReactor(deps: ReactorDeps) {
  const now = deps.now ?? Date.now;
  let link: { sock: ReactionSock; groupJids: ReadonlySet<string> } | null = null;
  let running = false;
  let stopped = false;

  const warn = (err: unknown, message: string, extra: object = {}): void =>
    deps.logger.warn({ ...extra, err: err instanceof Error ? err.message : String(err) }, message);

  async function run(): Promise<void> {
    if (running) return;
    running = true;
    try {
      deps.store.prune(now() - (deps.retentionMs ?? 7 * 24 * 60 * 60_000));
      // Re-read the link per message: it can drop or be replaced mid-pass.
      while (!stopped && link?.sock.ws.isOpen) {
        const due = deps.store.next(now(), link.groupJids, deps.emojis);
        if (!due) return;
        await send(link.sock, due);
      }
    } catch (err) {
      warn(err, 'reaction pass failed');
    } finally {
      running = false;
    }
  }

  async function send(sock: ReactionSock, { messageId, key, stage, attempts }: DueReaction): Promise<void> {
    try {
      // relayMessage, not sendMessage: only this one can wait for the server's
      // answer. sendMessage resolves once the bytes are written to the socket.
      await withTimeout(
        sock.relayMessage(
          key.remoteJid!,
          { reactionMessage: { key, text: deps.emojis[stage]!, senderTimestampMs: now() } },
          AWAIT_SERVER_ACK,
        ),
        deps.sendTimeoutMs ?? 90_000,
      );
    } catch (err) {
      const retryInMs = backoffDelayMs(attempts, {
        baseMs: RETRY_BASE_MS,
        maxMs: RETRY_MAX_MS,
        jitterRatio: 0.2,
      });
      // A send cut off by a reconnect is due again at once on the new link.
      deps.store.defer(messageId, link?.sock === sock ? now() + retryInMs : 0);
      warn(err, 'reaction failed, will retry', { messageId, stage, attempts: attempts + 1 });
      return;
    }
    if (stage === 'captured' && deps.emojis.stored) deps.store.markCapturedSent(messageId);
    else deps.store.remove(messageId);
    deps.logger.info({ messageId, stage }, 'reaction sent');
  }

  /**
   * Look for work soon. Deferred, so a caller inside a database transaction has
   * committed before the worker reads.
   */
  function kick(): void {
    if (!stopped) setImmediate(() => void run());
  }

  const timer = setInterval(kick, deps.intervalMs ?? 30_000);
  timer.unref();

  return {
    kick,
    /** Remember a captured message. May throw; call it in the transaction that queues the media. */
    track(messageId: string, key: WAMessageKey): void {
      deps.store.add(messageId, key);
      kick();
    },
    /**
     * Start using a connection. Call only once its whitelist is resolved:
     * reactions are sent in `groupJids` and nowhere else, so a group taken off
     * the whitelist gets none, even for media captured before.
     */
    connect(sock: ReactionSock, groupJids: Iterable<string>): void {
      link = { sock, groupJids: new Set(groupJids) };
      try {
        deps.store.resetBackoff();
      } catch (err) {
        warn(err, 'reaction backoff reset failed');
      }
      kick();
    },
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}
