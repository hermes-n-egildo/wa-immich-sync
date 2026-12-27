import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createGroupMetadataCache } from '../src/wa/groupMetadataCache.ts';

const G = '1@g.us';

function setup() {
  const ev = new EventEmitter();
  const groupMetadata = vi.fn(async (id: string) => ({ id, call: groupMetadata.mock.calls.length }));
  const clock = { at: 0 };
  const get = createGroupMetadataCache({ ev, groupMetadata } as never, () => clock.at);
  return { ev, groupMetadata, clock, get };
}

it('asks once for a series of sends, and again after five minutes', async () => {
  const s = setup();
  await Promise.all([s.get(G), s.get(G)]);
  s.clock.at += 4 * 60_000;
  await s.get(G);
  expect(s.groupMetadata).toHaveBeenCalledTimes(1);
  s.clock.at += 60_000;
  expect(await s.get(G)).toMatchObject({ call: 2 });
});

it.each([
  ['its members change', 'group-participants.update', { id: G, participants: [], action: 'add' }],
  ['it changes', 'groups.update', [{ id: '2@g.us' }, { id: G, announce: true }]],
])('asks again about a group when %s', async (_, event, update) => {
  const s = setup();
  await s.get(G);
  await s.get('3@g.us');
  s.ev.emit(event, update);
  expect(await s.get(G)).toMatchObject({ call: 3 });
  await s.get('3@g.us');
  expect(s.groupMetadata).toHaveBeenCalledTimes(3);
});

it('does not keep a failure', async () => {
  const s = setup();
  s.groupMetadata.mockRejectedValueOnce(new Error('timed out'));
  await expect(s.get(G)).rejects.toThrow('timed out');
  await expect(s.get(G)).resolves.toMatchObject({ id: G });
});
