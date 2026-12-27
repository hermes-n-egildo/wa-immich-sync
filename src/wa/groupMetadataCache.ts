import type { GroupMetadata, WASocket } from '@whiskeysockets/baileys';

const TTL_MS = 5 * 60_000;

/**
 * Baileys asks the server for the member list before every group message unless
 * the app supplies it, which would double the traffic of a series of reactions.
 * Belongs to one connection: changes made while disconnected are not announced,
 * so the next one must start empty. A member missing from a list that is a
 * moment old asks for a resend, which Baileys checks against the live list.
 */
export function createGroupMetadataCache(
  sock: Pick<WASocket, 'groupMetadata'> & { ev: Pick<WASocket['ev'], 'on'> },
  now: () => number = Date.now,
): (jid: string) => Promise<GroupMetadata> {
  const cache = new Map<string, { at: number; metadata: Promise<GroupMetadata> }>();
  sock.ev.on('group-participants.update', ({ id }) => void cache.delete(id));
  sock.ev.on('groups.update', (updates) => {
    for (const { id } of updates) if (id) cache.delete(id);
  });

  return (jid) => {
    const known = cache.get(jid);
    if (known && now() - known.at < TTL_MS) return known.metadata;
    const entry = { at: now(), metadata: sock.groupMetadata(jid) };
    cache.set(jid, entry);
    entry.metadata.catch(() => {
      if (cache.get(jid) === entry) cache.delete(jid);
    });
    return entry.metadata;
  };
}
