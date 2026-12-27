import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { watchWhitelist } from '../src/wa/whitelistWatch.ts';

const FAMILY = { id: '1@g.us', subject: 'Family' };
const WORK = { id: '2@g.us', subject: 'Work' };

function setup(entries = ['Family']) {
  const ev = new EventEmitter();
  const ws = { isOpen: true };
  const fetch = vi.fn(async (): Promise<unknown> => {
    // As Baileys does on every lookup.
    ev.emit('groups.update', [FAMILY, WORK]);
    return { [FAMILY.id]: FAMILY, [WORK.id]: WORK };
  });
  const onResolved = vi.fn();
  const onRenamed = vi.fn();
  const logger = { warn: vi.fn() };
  const watch = () =>
    watchWhitelist({
      sock: { ev, ws, groupFetchAllParticipating: fetch } as never,
      entries,
      logger,
      onResolved,
      onRenamed,
      retryBaseMs: 5,
    });
  return { ev, ws, fetch, onResolved, onRenamed, logger, watch };
}
const pause = () => new Promise((resolve) => setTimeout(resolve, 60));

it('reports nothing after a failed lookup, and retries until one succeeds', async () => {
  const s = setup();
  s.fetch.mockRejectedValueOnce(new Error('timed out')).mockRejectedValueOnce(new Error('timed out'));
  await s.watch();
  expect(s.onResolved).not.toHaveBeenCalled();
  await pause();
  expect(s.fetch).toHaveBeenCalledTimes(3);
  expect(s.onResolved).toHaveBeenCalledExactlyOnceWith([{ jid: '1@g.us', name: 'Family' }], [FAMILY, WORK]);
});

it('stops retrying once the connection is gone', async () => {
  const s = setup();
  s.fetch.mockRejectedValue(new Error('Connection Closed'));
  await s.watch();
  s.ws.isOpen = false;
  await pause();
  expect(s.fetch).toHaveBeenCalledTimes(1);
});

it('matches again when a group is renamed, and only then', async () => {
  const s = setup(['Family', WORK.id]);
  await s.watch();
  s.ev.emit('groups.update', [FAMILY, { id: '1@g.us', announce: true }, { id: '9@g.us', subject: 'Family' }]);
  expect(s.onRenamed).not.toHaveBeenCalled();

  s.ev.emit('groups.update', [{ id: '1@g.us', subject: 'Strangers' }]);
  expect(s.onRenamed).toHaveBeenLastCalledWith([{ jid: WORK.id, name: 'Work' }]);

  s.ev.emit('groups.update', [{ id: '1@g.us', subject: 'Family' }]);
  expect(s.onRenamed.mock.lastCall![0]).toHaveLength(2);
  expect(s.fetch).toHaveBeenCalledTimes(1);
});

it('leaves a group that only starts to match later for the next connection', async () => {
  const s = setup();
  await s.watch();
  s.ev.emit('groups.update', [{ id: WORK.id, subject: 'Family' }]);
  expect(s.onRenamed).toHaveBeenLastCalledWith([{ jid: FAMILY.id, name: 'Family' }]);
});
