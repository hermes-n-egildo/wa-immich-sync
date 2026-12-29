import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import makeWASocket from '@whiskeysockets/baileys';
import { startWaClient } from '../src/wa/client.ts';
import { openLogin } from '../src/wa/login.ts';

/**
 * startWaClient's only previous test constructed a WaClientOptions object
 * literal and immediately invoked the callback it just wrote — no production
 * code ran, so no real regression could ever fail it.
 *
 * This mocks Baileys wholesale: makeWASocket returns an EventEmitter-backed
 * fake socket under test control, and auth/version resolve instantly, so
 * startWaClient's actual `connection.update` handling runs for real. That
 * handling is what src/index.ts:338 depends on —
 * `if (attempt < alertSettings.reconnectFailures) return;` — which only
 * behaves correctly if `attempt` is 1-based and counts consecutive failures
 * since the last successful 'open', not a lifetime-cumulative or per-socket
 * count. If that counter semantics ever regressed (became cumulative, or
 * reset per socket generation instead of per successful open), no test would
 * catch it and the reconnect-failure alert would either never fire or fire
 * on the first blip.
 */
vi.mock('@whiskeysockets/baileys', () => ({
  default: vi.fn(() => ({ ev: Object.assign(new EventEmitter(), { flush: vi.fn(), process: vi.fn() }), ws: new EventEmitter(), end: vi.fn() })),
  DisconnectReason: { loggedOut: 401 },
  proto: { HistorySync: { HistorySyncType: { FULL: 2, RECENT: 3 } } },
  fetchLatestBaileysVersion: vi.fn(async () => ({ version: [2, 3000, 0] })),
}));
// Covered by its own test.
vi.mock('../src/wa/login.ts', () => ({
  openLogin: vi.fn(async () => ({ state: {}, saveCreds: vi.fn() })),
}));


interface FakeSock {
  ev: EventEmitter;
  ws: EventEmitter;
  end: ReturnType<typeof vi.fn>;
}

const sockFactory = vi.mocked(makeWASocket);

/** The fake socket returned by the i-th (0-based) call to makeWASocket. */
function sockAt(i: number): FakeSock {
  return sockFactory.mock.results[i]!.value as unknown as FakeSock;
}

// WaClientOptions.logger is a full pino Logger (client.ts uses it as such
// elsewhere), so a plain { info/warn/error } stub doesn't satisfy the type —
// use a real, silenced pino instance instead.
const logger = pino({ level: 'silent' });

function close(sock: FakeSock, statusCode: number): void {
  sock.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode } } },
  });
}

function open(sock: FakeSock): void {
  sock.ev.emit('connection.update', { connection: 'open' });
}

beforeEach(() => {
  sockFactory.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('startWaClient history filter', () => {
  it.each([
    { backfill: true, full: true },
    { backfill: false, full: false },
  ])('accepts FULL history only with backfill ($backfill), and always RECENT', async ({ backfill, full }) => {
    await startWaClient({
      authDir: '/tmp/does-not-matter',
      syncFullHistory: backfill,
      logger,
      onMessage: () => {},
    });
    const accepts = sockFactory.mock.calls[0]![0].shouldSyncHistoryMessage!;
    expect(accepts({ syncType: 2 })).toBe(full);
    expect(accepts({ syncType: 3 })).toBe(true);
  });
});

describe('startWaClient sending', () => {
  it('lets the app update a message before it leaves, and always looks up the current members', async () => {
    const options = { authDir: '/tmp/does-not-matter', syncFullHistory: false, logger, onMessage: () => {} };
    const message = { conversation: 'hi' };
    await startWaClient(options);
    expect(sockFactory.mock.calls[0]![0].patchMessageBeforeSending!(message, [])).toBe(message);
    // A cached list could still hold someone who has left, and send them the group key.
    expect(sockFactory.mock.calls[0]![0].cachedGroupMetadata).toBeUndefined();

    await startWaClient({ ...options, updateOutgoing: (m) => ({ ...m, conversation: 'new' }) });
    expect(sockFactory.mock.calls[1]![0].patchMessageBeforeSending!(message, [])).toEqual({ conversation: 'new' });
  });
});

it('ends the connection and tells the app when the login data fails', async () => {
  const onLoginFailure = vi.fn();
  vi.mocked(openLogin).mockClear();
  await startWaClient({ authDir: '/tmp/does-not-matter', syncFullHistory: false, logger, onMessage: () => {}, onLoginFailure });
  expect(onLoginFailure).not.toHaveBeenCalled();
  vi.mocked(openLogin).mock.calls[0]![2]();
  await Promise.resolve();
  expect(onLoginFailure).toHaveBeenCalledOnce();
  expect(sockAt(0).end).toHaveBeenCalledOnce();
});

it('reports once that it caught up, when no offline message has arrived for a while', async () => {
  vi.useFakeTimers();
  const onCaughtUp = vi.fn();
  const start = async () => {
    await startWaClient({ authDir: '/tmp/does-not-matter', syncFullHistory: false, logger, onMessage: () => {}, onCaughtUp });
    const { value } = sockFactory.mock.results.at(-1)! as { value: FakeSock & { ev: { process: ReturnType<typeof vi.fn> } } };
    const deliver = value.ev.process.mock.calls[0]![0] as (events: object) => void;
    return { sock: value, message: (type: string) => deliver({ 'messages.upsert': { type, messages: [] } }) };
  };
  const { sock, message } = await start();
  open(sock);
  message('append');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onCaughtUp).not.toHaveBeenCalled();

  sock.ev.emit('connection.update', { receivedPendingNotifications: true });
  await vi.advanceTimersByTimeAsync(4_000);
  message('append');
  await vi.advanceTimersByTimeAsync(4_000);
  expect(onCaughtUp).not.toHaveBeenCalled();
  message('notify'); // a live one: a busy chat must not put it off
  await vi.advanceTimersByTimeAsync(1_000);
  expect(onCaughtUp).toHaveBeenCalledExactlyOnceWith(sock);
  message('append');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onCaughtUp).toHaveBeenCalledOnce();

  const next = await start();
  next.sock.ev.emit('connection.update', { receivedPendingNotifications: true });
  close(next.sock, 401);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onCaughtUp).toHaveBeenCalledOnce();
});

describe('startWaClient reconnect scheduling', () => {
  it('invokes onReconnectScheduled when the connection closes for a non-logout reason', async () => {
    vi.useFakeTimers();
    const onReconnectScheduled = vi.fn();
    const onLoggedOut = vi.fn();

    await startWaClient({
      authDir: '/tmp/does-not-matter',
      syncFullHistory: false,
      logger,
      onMessage: () => {},
      onReconnectScheduled,
      onLoggedOut,
    });

    close(sockAt(0), 500);

    expect(onReconnectScheduled).toHaveBeenCalledTimes(1);
    expect(onLoggedOut).not.toHaveBeenCalled();
    expect(onReconnectScheduled).toHaveBeenCalledWith({
      attempt: 1,
      delayMs: expect.any(Number),
      statusCode: 500,
    });
  });

  it('does not schedule a reconnect after a logout close', async () => {
    vi.useFakeTimers();
    const onReconnectScheduled = vi.fn();
    const onLoggedOut = vi.fn();

    await startWaClient({
      authDir: '/tmp/does-not-matter',
      syncFullHistory: false,
      logger,
      onMessage: () => {},
      onReconnectScheduled,
      onLoggedOut,
    });

    close(sockAt(0), 401); // DisconnectReason.loggedOut, per the mock above

    expect(onReconnectScheduled).not.toHaveBeenCalled();
    expect(onLoggedOut).toHaveBeenCalledExactlyOnceWith(sockAt(0));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sockFactory).toHaveBeenCalledTimes(1); // no reconnect socket created
  });

  it('numbers attempt 1-based, carries consecutive failures across socket generations, and resets after a successful open', async () => {
    vi.useFakeTimers();
    const attempts: number[] = [];

    await startWaClient({
      authDir: '/tmp/does-not-matter',
      syncFullHistory: false,
      logger,
      onMessage: () => {},
      onReconnectScheduled: ({ attempt }) => attempts.push(attempt),
    });

    // Generation 1 closes without ever opening -> first-ever failure -> 1.
    close(sockAt(0), 500);
    expect(attempts).toEqual([1]);

    // Let the scheduled reconnect actually run so generation 2 is created.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockFactory).toHaveBeenCalledTimes(2);

    // Generation 2 also closes without opening. The count must be
    // consecutive SINCE THE LAST SUCCESSFUL OPEN — carried into generation 2
    // via `{...opts, reconnectAttempt: nextAttempt}` — not reset just
    // because the socket object itself was replaced.
    close(sockAt(1), 500);
    expect(attempts).toEqual([1, 2]);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockFactory).toHaveBeenCalledTimes(3);

    // Generation 3 opens successfully, THEN closes: the in-scope counter was
    // reset to 0 by 'open', so this close reports attempt 1 again — not 3.
    open(sockAt(2));
    close(sockAt(2), 500);
    expect(attempts).toEqual([1, 2, 1]);
  });

  it('still schedules the reconnect when onReconnectScheduled throws', async () => {
    vi.useFakeTimers();

    await startWaClient({
      authDir: '/tmp/does-not-matter',
      syncFullHistory: false,
      logger,
      onMessage: () => {},
      onReconnectScheduled: () => {
        throw new Error('alerting failed');
      },
    });

    close(sockAt(0), 500);

    // A throwing callback must not leave the link permanently dead — the one
    // WhatsApp-side fault this alert channel can still report must not
    // itself break reconnection.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockFactory).toHaveBeenCalledTimes(2);
  });
});

describe('startWaClient onFrame', () => {
  it('fires onFrame on every inbound WebSocket frame, independent of onMessage/onReady', async () => {
    const onFrame = vi.fn();

    await startWaClient({
      authDir: '/tmp/does-not-matter',
      syncFullHistory: false,
      logger,
      onMessage: () => {},
      onFrame,
    });

    const sock = sockAt(0);
    sock.ws.emit('message');
    sock.ws.emit('message');
    sock.ws.emit('message');

    // No chat message and no connection.update ever fired — proves this is
    // a link-liveness signal, not a repackaging of onMessage/onReady.
    expect(onFrame).toHaveBeenCalledTimes(3);
  });

  it('does not let a throwing onFrame break the stall watchdog touch that precedes it', async () => {
    await startWaClient({
      authDir: '/tmp/does-not-matter',
      syncFullHistory: false,
      logger,
      onMessage: () => {},
      onFrame: () => {
        throw new Error('stamping failed');
      },
    });

    // Must not throw out of the emitter and must not prevent later frames
    // (e.g. a genuine keepalive) from being processed.
    expect(() => sockAt(0).ws.emit('message')).not.toThrow();
  });
});

it('tracks complete accepted batches and stops reconnects on supervised restart without logging out', async () => {
  vi.useFakeTimers();
  const controller = new AbortController(); let finish!: () => void;
  let finishDeferred!: () => void;
  const beforeDisconnect = vi.fn(() => new Promise<void>((resolve) => { finishDeferred = resolve; }));
  const onMessage = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  const tasks: Promise<void>[] = [];
  const socket = await startWaClient({ authDir: '/unused', syncFullHistory: false, logger, onMessage,
    signal: controller.signal, beforeDisconnect, onDelivery: (task) => { tasks.push(task); } });
  const deliver = vi.mocked(socket.ev.process).mock.calls[0]![0];
  deliver({ 'messages.upsert': { messages: [{ key: { id: 'first' } }, { key: { id: 'second' } }], type: 'notify' } });
  expect(tasks).toHaveLength(1); expect(onMessage).toHaveBeenCalledTimes(1);
  controller.abort(); expect(socket.ev.flush).toHaveBeenCalledOnce(); expect(socket.end).not.toHaveBeenCalled();
  finish(); await Promise.resolve(); await Promise.resolve();
  expect(onMessage).toHaveBeenCalledTimes(2);
  finish(); await tasks[0];
  await vi.advanceTimersByTimeAsync(0);
  expect(beforeDisconnect).toHaveBeenCalledOnce(); expect(socket.end).not.toHaveBeenCalled();
  finishDeferred(); await vi.advanceTimersByTimeAsync(0);
  expect(socket.end).toHaveBeenCalledOnce();
  close(sockAt(0), 500); await vi.advanceTimersByTimeAsync(400_000);
  expect(sockFactory).toHaveBeenCalledOnce();
});
