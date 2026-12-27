import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { watchWhitelist } from '../src/wa/whitelistWatch.ts';
import { renameNotice } from './helpers/renameNotice.ts';

const FAMILY = { id: '1@g.us', subject: 'Family' };
const WORK = { id: '2@g.us', subject: 'Work' };

function setup(entries = ['Family']) {
  const ws = Object.assign(new EventEmitter(), { isOpen: true });
  const fetch = vi.fn(async (): Promise<unknown> => ({ [FAMILY.id]: FAMILY, [WORK.id]: WORK }));
  const onResolved = vi.fn();
  const onRenamed = vi.fn();
  const logger = { warn: vi.fn() };
  const watch = () =>
    watchWhitelist({
      sock: { ws, groupFetchAllParticipating: fetch, user: { id: '100:7@s.whatsapp.net', lid: '900:7@lid' } } as never,
      entries,
      logger,
      onResolved,
      onRenamed,
      retryBaseMs: 5,
    });
  return { ws, rename: (id: string, subject: string, t?: number) => ws.emit('CB:notification', renameNotice(id, subject, t)), fetch, onResolved, onRenamed, logger, watch };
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
  for (const [type, tag] of [['w:gp2', 'announcement'], ['other', 'subject']]) {
    s.ws.emit('CB:notification', { tag: 'notification', attrs: { type, from: FAMILY.id }, content: [{ tag, attrs: { subject: 'X' } }] });
  }
  expect(s.onRenamed).not.toHaveBeenCalled();

  s.rename(FAMILY.id, 'Strangers');
  expect(s.onRenamed).toHaveBeenLastCalledWith([{ jid: WORK.id, name: 'Work' }]);

  s.rename(FAMILY.id, 'Family', 2_001);
  expect(s.onRenamed.mock.lastCall![0]).toHaveLength(2);
  expect(s.fetch).toHaveBeenCalledTimes(1);
});

it('leaves a group that only starts to match later for the next connection', async () => {
  const s = setup();
  await s.watch();
  s.rename(WORK.id, 'Family');
  expect(s.onRenamed).toHaveBeenLastCalledWith([{ jid: FAMILY.id, name: 'Family' }]);
});

it('honours a rename that arrives before the answer to the lookup', async () => {
  const s = setup();
  s.fetch.mockRejectedValueOnce(new Error('timed out'));
  await s.watch();
  s.rename(FAMILY.id, 'Strangers');
  expect(s.onRenamed).not.toHaveBeenCalled();
  await pause();
  // The answer still has the old name. Capture may use it, reactions may not.
  expect(s.onResolved).toHaveBeenCalledExactlyOnceWith([{ jid: FAMILY.id, name: 'Family' }], [FAMILY, WORK]);
  expect(s.onRenamed).toHaveBeenCalledExactlyOnceWith([]);
  expect(s.onRenamed.mock.invocationCallOrder[0]).toBeGreaterThan(s.onResolved.mock.invocationCallOrder[0]!);

  s.rename(FAMILY.id, 'Family', 2_001);
  expect(s.onRenamed).toHaveBeenLastCalledWith([{ jid: FAMILY.id, name: 'Family' }]);
});

it('ignores a rename that is older than the name it already knows', async () => {
  const s = setup();
  await s.watch();
  s.rename(FAMILY.id, 'Strangers', 2_000);
  s.rename(FAMILY.id, 'Family', 1_999); // caught up late
  expect(s.onRenamed).toHaveBeenLastCalledWith([]);

  // Same second: the answer may still have the old name.
  const tie = setup();
  tie.fetch.mockImplementationOnce(async () => {
    tie.rename(FAMILY.id, 'Strangers', 1_500);
    return { [FAMILY.id]: { ...FAMILY, subjectTime: 1_500 } };
  });
  await tie.watch();
  expect(tie.onRenamed).toHaveBeenLastCalledWith([]);

  // The answer to the lookup knows better than an old rename that came first.
  const later = setup();
  later.fetch.mockImplementationOnce(async () => {
    later.rename(FAMILY.id, 'Strangers', 1_000);
    return { [FAMILY.id]: { ...FAMILY, subjectTime: 1_500 } };
  });
  await later.watch();
  expect(later.onResolved).toHaveBeenCalledOnce();
  expect(later.onRenamed).not.toHaveBeenCalled();
});

it('reports a rename that overtook the lookup even if handling the answer fails', async () => {
  const s = setup();
  s.fetch.mockImplementationOnce(async () => {
    s.rename(FAMILY.id, 'Strangers');
    return { [FAMILY.id]: FAMILY };
  });
  s.onResolved.mockImplementationOnce(() => {
    throw new Error('database is locked');
  });
  await s.watch();
  expect(s.onRenamed).toHaveBeenLastCalledWith([]);
  await pause();
  expect(s.onResolved).toHaveBeenCalledTimes(2); // tried again
  expect(s.onRenamed).toHaveBeenLastCalledWith([]);
});

const membership = (tag: string, participant: Record<string, string>, t = 100) => ({
  tag: 'notification',
  attrs: { type: 'w:gp2', from: FAMILY.id, t: String(t) },
  content: [{ tag, attrs: {}, content: [{ tag: 'participant', attrs: { jid: '901@lid' } }, { tag: 'participant', attrs: participant }] }],
});

it.each([
  ['remove', { jid: '900@lid' }],
  ['remove', { jid: '100@s.whatsapp.net' }],
  ['remove', { jid: '5@lid', phone_number: '100@s.whatsapp.net' }],
  ['remove', { jid: '5@s.whatsapp.net', lid: '900@lid' }],
  ['leave', { jid: '900@lid' }],
])('no longer trusts the name of a group this account is taken out of: %s %o', async (tag, participant) => {
  const s = setup(['Family', 'Work']);
  await s.watch();
  s.ws.emit('CB:notification', membership(tag, participant));
  expect(s.onRenamed).toHaveBeenLastCalledWith([{ jid: WORK.id, name: 'Work' }]);
  s.ws.emit('CB:notification', membership('add', participant));
  expect(s.onRenamed).toHaveBeenLastCalledWith([{ jid: WORK.id, name: 'Work' }]);
  s.rename(FAMILY.id, 'Family', 200); // now it is known again
  expect(s.onRenamed.mock.lastCall![0]).toHaveLength(2);
});

it('also if that happens during the lookup', async () => {
  const s = setup();
  s.fetch.mockImplementationOnce(async () => {
    s.ws.emit('CB:notification', membership('remove', { jid: '900@lid' }));
    return { [FAMILY.id]: { ...FAMILY, subjectTime: 50 } };
  });
  await s.watch();
  expect(s.onRenamed).toHaveBeenLastCalledWith([]);
});

it('keeps a group when others leave it, or when it is whitelisted by its jid', async () => {
  const s = setup([FAMILY.id]);
  await s.watch();
  s.ws.emit('CB:notification', membership('remove', { jid: '902@lid' }));
  expect(s.onRenamed).not.toHaveBeenCalled();
  s.ws.emit('CB:notification', membership('remove', { jid: '900@lid' }));
  expect(s.onRenamed.mock.lastCall![0]).toMatchObject([{ jid: FAMILY.id }]);
});

it.each([['Family', 'Strangers'], ['Strangers', 'Family']])('trusts neither of two names from the same second: %s, %s', async (...order) => {
  const s = setup();
  await s.watch();
  for (const name of order) s.rename(FAMILY.id, name, 2_000);
  expect(s.onRenamed).toHaveBeenLastCalledWith([]);
  s.rename(FAMILY.id, 'Family', 2_001);
  expect(s.onRenamed.mock.lastCall![0]).toHaveLength(1);
  s.rename(FAMILY.id, 'Family', 2_001); // the same one again
  expect(s.onRenamed.mock.lastCall![0]).toHaveLength(1);
});
