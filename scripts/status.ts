import { getDedupDb, getHealthFile, getHealthSettings } from '../src/config.ts';
import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { readHeartbeat } from '../src/health/heartbeat.ts';

/**
 * Print a quick summary of what has synced so far, and — as important —
 * what is still sitting in the outbox waiting on `drain`. The `synced`
 * count alone is blind to a stuck drain (bad API key, a poison row, Immich
 * down): it just freezes, with nothing to tell an operator whether 0 or
 * 4,000 photos are queued behind it. Both tables live on the same sqlite
 * connection. Inspect either schema without invoking store constructors:
 * those migrate tables and would break a still-running legacy daemon.
 */
const path = getDedupDb();
const db = existsSync(path) ? new Database(path, { readonly: true, fileMustExist: true }) : undefined;
const hasTable = (name: string) => !!db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const columns = (name: string) => (db!.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[]).map((c) => c.name);
const countByTarget = (name: string) => !hasTable(name) ? [] : db!.prepare(
  `SELECT ${columns(name).includes('target_id') ? 'target_id' : "'default' AS target_id"}, COUNT(*) AS c FROM ${name} GROUP BY 1`,
).all();
// One read transaction gives a consistent snapshot and releases it before
// asynchronous heartbeat I/O. An absent database stays absent.
const inspect = () => {
  const synced = hasTable('synced'); const queued = hasTable('outbox');
  const { total, last } = synced ? db!.prepare('SELECT COUNT(*) AS total, MAX(created_at) AS last FROM synced').get() as { total: number; last: number | null } : { total: 0, last: null };
  const snapshot = queued ? db!.prepare(`SELECT COUNT(*) AS depth, MIN(created_at) AS oldest, MAX(attempts) AS maxAttempts,
    (SELECT last_error FROM outbox WHERE last_error IS NOT NULL ORDER BY next_try_at DESC LIMIT 1) AS lastError FROM outbox`).get() as
    { depth: number; oldest: number | null; maxAttempts: number | null; lastError: string | null } : { depth: 0, oldest: null, maxAttempts: null, lastError: null };
  const lastQueries = [
    ...(synced ? [`SELECT group_jid, ${columns('synced').includes('captured_at') ? 'COALESCE(captured_at, created_at)' : 'created_at'} AS at FROM synced`] : []),
    ...(queued ? ['SELECT group_jid, captured_at AS at FROM outbox'] : []),
  ];
  return {
    total, last, snapshot, syncedByTarget: countByTarget('synced'), pendingByTarget: countByTarget('outbox'),
    cutover: hasTable('capture_metadata') ? (db!.prepare("SELECT value FROM capture_metadata WHERE key='legacy_zip_cutover'").get() as { value: number } | undefined)?.value : undefined,
    byGroup: synced ? db!.prepare('SELECT group_jid, COUNT(*) AS c FROM synced GROUP BY group_jid ORDER BY c DESC').all() as { group_jid: string; c: number }[] : [],
    lastSeen: lastQueries.length ? db!.prepare(`SELECT group_jid, MAX(at) AS at FROM (${lastQueries.join(' UNION ALL ')}) GROUP BY group_jid ORDER BY at`).all() as { group_jid: string; at: number }[] : [],
    sent: hasTable('alert_state') ? db!.prepare('SELECT condition, last_sent_at AS lastSentAt FROM alert_state ORDER BY condition').all() as { condition: string; lastSentAt: number }[] : [],
  };
};
const state = db ? db.transaction(inspect)() : inspect();
db?.close();

console.log('wa-immich-sync status');
console.log('---------------------');
console.log('Total synced assets:', state.total);
console.log('Synced by target:', state.syncedByTarget);
console.log('Pending by target:', state.pendingByTarget);
if (state.cutover) console.log('Legacy ZIP cutover:', new Date(state.cutover).toISOString());

const last = state.last;
console.log('Last synced at:     ', last ? new Date(last).toISOString() : 'never');

const byGroup = state.byGroup;
if (byGroup.length > 0) {
  console.log('By group:');
  for (const row of byGroup) console.log(`  ${row.group_jid}: ${row.c}`);
}

console.log();
console.log('Outbox (captured, not yet in Immich)');
console.log('-------------------------------------');
const snapshot = state.snapshot;
console.log('Pending:             ', snapshot.depth);
console.log(
  'Oldest pending age:  ',
  snapshot.oldest === null ? 'n/a' : `${Math.round(Math.max(0, Date.now() - snapshot.oldest) / 1000)}s`,
);
console.log('Highest attempts:    ', snapshot.maxAttempts ?? 0);
console.log('Most recent error:   ', snapshot.lastError ?? 'none');

console.log();
console.log('Health');
console.log('------');
const beat = await readHeartbeat(getHealthFile());
const { staleMs } = getHealthSettings();
if (beat === null) {
  console.log('Heartbeat:            none (daemon not running, or HEALTH_FILE is elsewhere)');
} else {
  const daemonAge = Date.now() - beat.daemon;
  console.log(`Daemon heartbeat:     ${Math.round(daemonAge / 1000)}s ago${daemonAge > staleMs ? '  <-- STALE' : ''}`);
  if (beat.wa === null) {
    console.log('WhatsApp activity:    never this boot');
  } else {
    const waAge = Date.now() - beat.wa;
    console.log(`WhatsApp activity:    ${Math.round(waAge / 1000)}s ago${waAge > staleMs ? '  <-- STALE' : ''}`);
  }
}

console.log();
console.log('Last media per group (send time)');
console.log('---------------------------------');
const lastSeen = state.lastSeen;
if (lastSeen.length === 0) console.log('  (nothing captured yet)');
for (const { group_jid, at } of lastSeen) {
  console.log(`  ${group_jid}: ${new Date(at).toISOString()} (${Math.round((Date.now() - at) / 3_600_000)}h ago)`);
}

console.log();
console.log('Alerts sent');
console.log('-----------');
const sent = state.sent;
if (sent.length === 0) console.log('  (none)');
for (const a of sent) console.log(`  ${a.condition}: ${new Date(a.lastSentAt).toISOString()}`);
