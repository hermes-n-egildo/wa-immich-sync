import {
  areJidsSameUser,
  getBinaryNodeChild,
  getBinaryNodeChildren,
  jidNormalizedUser,
  type BinaryNode,
  type WASocket,
} from '@whiskeysockets/baileys';
import type { GroupConfig } from '../types.ts';
import { backoffDelayMs } from '../util/backoff.ts';
import { resolveWhitelist, type GroupInfo } from './groupResolver.ts';

export interface WhitelistWatchOptions {
  sock: Pick<WASocket, 'groupFetchAllParticipating' | 'user'> & {
    ws: Pick<WASocket['ws'], 'isOpen' | 'on'>;
  };
  /** Raw whitelist entries: group names or jids. */
  entries: string[];
  logger: { warn: (...a: unknown[]) => void };
  /** The groups were looked up on this connection. */
  onResolved: (resolved: GroupConfig[], groups: GroupInfo[]) => void;
  /**
   * A group was renamed, or left, since the connection opened. Lists the groups from
   * onResolved that match now. If that happened during the lookup, it is called
   * right after onResolved, before any other work gets a turn. One that only
   * starts to match is left for the next connection.
   */
  onRenamed: (resolved: GroupConfig[]) => void;
  retryBaseMs?: number;
}

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

/**
 * Resolve the whitelist for one connection and follow group renames on it.
 * Returns after the first lookup, successful or not; a failed one is retried in
 * the background for as long as the connection is open. Never rejects.
 */
export async function watchWhitelist(opts: WhitelistWatchOptions): Promise<void> {
  const { sock, entries, logger } = opts;
  let found: GroupInfo[] | null = null;
  let matched = new Set<string>();
  /** The latest name of each group, '' if unknown, and since when (seconds, WhatsApp's clock). */
  const names = new Map<string, { subject: string; since: number }>();

  // The notification itself, not Baileys' groups.update event: that can be held
  // back and then merged with the list from a lookup, which loses the new name.
  sock.ws.on('CB:notification', (node: BinaryNode) => {
    // It can be renamed while this account is out of it, and nobody tells us: when we
    // are added back, its name is unknown. A group whitelisted by its jid still matches.
    const subject = removesUs(node) ? '' : getBinaryNodeChild(node, 'subject')?.attrs.subject;
    if (node.attrs.type !== 'w:gp2' || !node.attrs.from || subject === undefined) return;
    const id = jidNormalizedUser(node.attrs.from);
    const since = Number(node.attrs.t ?? Date.now() / 1000);
    // While catching up after being offline, old renames can arrive after newer ones.
    // Within the same second nobody can tell which came last, so the name is unknown.
    const known = names.get(id);
    const unsure = known?.since === since && known.subject !== subject;
    if (since >= (known?.since ?? 0)) names.set(id, { subject: unsure ? '' : subject, since });
    if (found) reportNames(found);
  });

  /** This account left the group or was removed from it. */
  function removesUs(node: BinaryNode): boolean {
    const us = [sock.user?.id, sock.user?.lid].filter((jid) => jid !== undefined);
    return ['remove', 'leave']
      .flatMap((tag) => getBinaryNodeChildren(getBinaryNodeChild(node, tag), 'participant'))
      .flatMap(({ attrs }) => [attrs.jid, attrs.phone_number, attrs.lid])
      .some((jid) => jid !== undefined && us.some((own) => areJidsSameUser(jid, own)));
  }

  function reportNames(groups: GroupInfo[]): void {
    const current = groups.map(({ id, subject }) => ({ id, subject: names.get(id)?.subject ?? subject }));
    opts.onRenamed(resolveWhitelist(current, entries).resolved.filter((g) => matched.has(g.jid)));
  }

  async function lookup(attempt: number): Promise<void> {
    try {
      const answer = Object.values(await sock.groupFetchAllParticipating());
      const groups = answer.map(({ id, subject }) => ({ id, subject }));
      const { resolved, warnings } = resolveWhitelist(groups, entries);
      for (const w of warnings) logger.warn({ warning: w }, 'whitelist');
      found = groups;
      matched = new Set(resolved.map((g) => g.jid));
      // The answer can be older than a rename that arrived before it, also if the
      // times are equal, as they are in whole seconds.
      for (const { id, subject, subjectTime } of answer) {
        const since = subjectTime || 0;
        if (since > (names.get(id)?.since ?? -1)) names.set(id, { subject, since });
      }
      try {
        opts.onResolved(resolved, groups);
      } finally {
        // Also if that failed halfway: it can have started reactions by then.
        if (groups.some(({ id, subject }) => names.get(id)?.subject !== subject)) reportNames(groups);
      }
    } catch (err) {
      const retryInMs = backoffDelayMs(attempt, {
        baseMs: opts.retryBaseMs ?? RETRY_BASE_MS,
        maxMs: RETRY_MAX_MS,
      });
      logger.warn({ err: (err as Error).message, retryInMs }, 'group resolution failed');
      setTimeout(() => {
        if (sock.ws.isOpen) void lookup(attempt + 1);
      }, retryInMs).unref();
    }
  }

  await lookup(0);
}
