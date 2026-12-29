'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'rollup-mobile-stats.js');
const DAY_MS = 86400000;

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollup-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'mobile.db');
    const db = new Database(file);
    db.exec(`
        CREATE TABLE mobile_events (received_at INTEGER, event_type TEXT, platform TEXT,
            app_version TEXT, station_id TEXT, brand_id TEXT, severity TEXT,
            session_id TEXT, device_id TEXT, user_id TEXT);
        CREATE TABLE mobile_raw (received_at INTEGER);
    `);
    for (const at of [Date.now() - 120 * DAY_MS, Date.now() - DAY_MS]) {
        db.prepare("INSERT INTO mobile_events (received_at, event_type) VALUES (?, 'open')").run(at);
        db.prepare('INSERT INTO mobile_raw VALUES (?)').run(at);
    }
    db.close();
    return file;
}

function run(file, ...args) {
    execFileSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, MOBILE_DB_PATH: file } });
    const db = new Database(file);
    const count = (sql) => db.prepare(sql).get().n;
    const result = {
        events: count('SELECT COUNT(*) AS n FROM mobile_events'),
        raw: count('SELECT COUNT(*) AS n FROM mobile_raw'),
        rolledUp: count("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'mobile_daily_totals'")
            ? count('SELECT COALESCE(SUM(events), 0) AS n FROM mobile_daily_totals')
            : 0,
    };
    db.close();
    return result;
}

test('dry run deletes nothing', (t) => {
    assert.deepStrictEqual(run(fixture(t)), { events: 2, raw: 2, rolledUp: 0 });
});

test('--apply rolls up old rows, keeps recent rows, and is safe to repeat', (t) => {
    const file = fixture(t);
    assert.deepStrictEqual(run(file, '--apply'), { events: 1, raw: 1, rolledUp: 1 });
    assert.deepStrictEqual(run(file, '--apply'), { events: 1, raw: 1, rolledUp: 1 });
});
