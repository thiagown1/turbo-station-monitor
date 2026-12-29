#!/usr/bin/env node
/**
 * Roll up old mobile telemetry into daily statistics, then delete the raw rows.
 *
 * Dry run by default. Pass --apply to write and delete.
 *   node scripts/rollup-mobile-stats.js [--days=90] [--apply]
 *
 * Days are Brazil local days (UTC-3). Only complete days older than the cutoff are
 * rolled up. A day's stats are written and verified before its raw rows are deleted.
 * Re-running is safe: stats use INSERT OR REPLACE and deleted days have no rows left.
 */
'use strict';

const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = process.env.MOBILE_DB_PATH || path.join(__dirname, '..', 'db', 'mobile.db');
const DAYS = Number((process.argv.find((a) => a.startsWith('--days=')) || '--days=90').split('=')[1]);
const APPLY = process.argv.includes('--apply');
const TZ_OFFSET_MS = -3 * 3600 * 1000;
const DAY_MS = 86400000;
const CHUNK = 5000;

if (!Number.isFinite(DAYS) || DAYS < 30) throw new Error('--days must be a number >= 30');

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 30000');

db.exec(`
  CREATE TABLE IF NOT EXISTS mobile_daily_stats (
    day         TEXT NOT NULL,
    event_type  TEXT NOT NULL,
    platform    TEXT NOT NULL,
    app_version TEXT NOT NULL,
    station_id  TEXT NOT NULL,
    brand_id    TEXT NOT NULL,
    severity    TEXT NOT NULL,
    events      INTEGER NOT NULL,
    sessions    INTEGER NOT NULL,
    devices     INTEGER NOT NULL,
    users       INTEGER NOT NULL,
    PRIMARY KEY (day, event_type, platform, app_version, station_id, brand_id, severity)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS mobile_daily_totals (
    day      TEXT PRIMARY KEY,
    events   INTEGER NOT NULL,
    sessions INTEGER NOT NULL,
    devices  INTEGER NOT NULL,
    users    INTEGER NOT NULL
  ) WITHOUT ROWID;
`);

// Start of the Brazil-local day that is DAYS days back. Everything before it is eligible.
const now = Date.now();
const localMidnight = (ms) => Math.floor((ms + TZ_OFFSET_MS) / DAY_MS) * DAY_MS - TZ_OFFSET_MS;
const cutoff = localMidnight(now - DAYS * DAY_MS);
const dayExpr = "strftime('%Y-%m-%d', (received_at + (-10800000)) / 1000, 'unixepoch')";

const first = db.prepare('SELECT MIN(received_at) AS m FROM mobile_events').get().m;
if (first === null || first >= cutoff) {
  console.log('Nothing older than the cutoff.');
  process.exit(0);
}

console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}: cutoff ${new Date(cutoff).toISOString()} (${DAYS} days, Brazil day boundary)`);
const eligible = db.prepare('SELECT COUNT(*) AS n FROM mobile_events WHERE received_at < ?').get(cutoff).n;
const eligibleRaw = db.prepare('SELECT COUNT(*) AS n FROM mobile_raw WHERE received_at < ?').get(cutoff).n;
console.log(`Eligible: ${eligible} mobile_events, ${eligibleRaw} mobile_raw rows`);
if (!APPLY) process.exit(0);

const upsertStats = db.prepare(`
  INSERT OR REPLACE INTO mobile_daily_stats
  SELECT ${dayExpr}, COALESCE(event_type,''), COALESCE(platform,''), COALESCE(app_version,''),
         COALESCE(station_id,''), COALESCE(brand_id,''), COALESCE(severity,''),
         COUNT(*), COUNT(DISTINCT session_id), COUNT(DISTINCT device_id), COUNT(DISTINCT user_id)
  FROM mobile_events WHERE received_at >= ? AND received_at < ?
  GROUP BY 1,2,3,4,5,6,7`);
const upsertTotals = db.prepare(`
  INSERT OR REPLACE INTO mobile_daily_totals
  SELECT ${dayExpr}, COUNT(*), COUNT(DISTINCT session_id), COUNT(DISTINCT device_id), COUNT(DISTINCT user_id)
  FROM mobile_events WHERE received_at >= ? AND received_at < ? GROUP BY 1`);
const countEvents = db.prepare('SELECT COUNT(*) AS n FROM mobile_events WHERE received_at >= ? AND received_at < ?');
const hasTotals = db.prepare('SELECT 1 FROM mobile_daily_totals WHERE day = ?');
const sumStats = db.prepare('SELECT COALESCE(SUM(events),0) AS n FROM mobile_daily_stats WHERE day = ?');
const delChunk = (table) => db.prepare(
  `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE received_at >= ? AND received_at < ? LIMIT ${CHUNK})`);
const delEvents = delChunk('mobile_events');
const delRaw = delChunk('mobile_raw');

let day = localMidnight(first);
let totalEvents = 0;
let totalRaw = 0;
while (day < cutoff) {
  const next = day + DAY_MS;
  const label = new Date(day + TZ_OFFSET_MS).toISOString().slice(0, 10);
  const expected = countEvents.get(day, next).n;
  // Stats are written in one transaction, so an existing totals row means the day is complete.
  // Never recompute it: a run stopped mid-delete would otherwise overwrite it with partial counts.
  if (expected > 0 && !hasTotals.get(label)) {
    db.transaction(() => { upsertStats.run(day, next); upsertTotals.run(day, next); })();
    const stored = sumStats.get(label).n;
    if (stored !== expected) {
      throw new Error(`Stats mismatch for ${label}: events=${expected}, stats=${stored}. Nothing deleted for this day.`);
    }
  }
  // Events first: mobile_events.raw_id references mobile_raw(id).
  for (;;) { const c = delEvents.run(day, next).changes; totalEvents += c; if (c < CHUNK) break; }
  for (;;) { const c = delRaw.run(day, next).changes; totalRaw += c; if (c < CHUNK) break; }
  if (expected > 0) console.log(`${label}: ${expected} events deleted`);
  day = next;
}
console.log(`Done. Deleted ${totalEvents} mobile_events and ${totalRaw} mobile_raw rows.`);
db.pragma('wal_checkpoint(PASSIVE)');
db.close();
