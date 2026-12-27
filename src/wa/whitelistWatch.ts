import type { WASocket } from '@whiskeysockets/baileys';
import type { GroupConfig } from '../types.ts';
import { backoffDelayMs } from '../util/backoff.ts';
import { resolveWhitelist, type GroupInfo } from './groupResolver.ts';

export interface WhitelistWatchOptions {
  sock: Pick<WASocket, 'groupFetchAllParticipating'> & {
    ev: Pick<WASocket['ev'], 'on'>;
    ws: { readonly isOpen: boolean };
  };
  /** Raw whitelist entries: group names or jids. */
  entries: string[];
  logger: { warn: (...a: unknown[]) => void };
  /** The groups were looked up on this connection. */
  onResolved: (resolved: GroupConfig[], groups: GroupInfo[]) => void;
  /**
   * A group was renamed since. Lists the groups from onResolved that match now.
   * One that only starts to match is left for the next connection.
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
  let names: Map<string, string> | null = null;
  let matched = new Set<string>();

  // Compared with the known name, not acted on blindly: Baileys also emits this
  // event for every group on each lookup.
  sock.ev.on('groups.update', (updates) => {
    if (!names) return;
    let renamed = false;
    for (const { id, subject } of updates) {
      if (!id || subject === undefined || !names.has(id) || names.get(id) === subject) continue;
      names.set(id, subject);
      renamed = true;
    }
    if (!renamed) return;
    const groups = [...names].map(([id, subject]) => ({ id, subject }));
    opts.onRenamed(resolveWhitelist(groups, entries).resolved.filter((g) => matched.has(g.jid)));
  });

  async function lookup(attempt: number): Promise<void> {
    try {
      const groups = Object.values(await sock.groupFetchAllParticipating()).map(({ id, subject }) => ({
        id,
        subject,
      }));
      const { resolved, warnings } = resolveWhitelist(groups, entries);
      for (const w of warnings) logger.warn({ warning: w }, 'whitelist');
      names = new Map(groups.map((g) => [g.id, g.subject]));
      matched = new Set(resolved.map((g) => g.jid));
      opts.onResolved(resolved, groups);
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
