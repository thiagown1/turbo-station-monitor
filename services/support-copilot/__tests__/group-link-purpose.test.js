/**
 * Group link purposes — which linked group gets a partner's reports and which
 * gets its alerts (routes/groups.js + the lib/db.js migration).
 *
 * The invariants that matter:
 *  - a partner's reports (they carry revenue) never move to another group
 *    unless somebody says so;
 *  - for each partner and brand, at most one group holds each purpose.
 *
 * Run: node --test services/support-copilot/__tests__/group-link-purpose.test.js
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, beforeEach, describe, test } = require('node:test');
const Database = require('better-sqlite3');

const dbPath = path.join(os.tmpdir(), `support-copilot-group-purpose-${process.pid}-${Date.now()}.sqlite`);

// A database created before purposes existed: "legacy" has two groups (only the
// most recently saved one receives anything today) and "solo" has one.
const seed = new Database(dbPath);
seed.exec(`
  CREATE TABLE group_partner_links (
    group_jid TEXT NOT NULL, conversation_id TEXT, brand_id TEXT, partner_id TEXT NOT NULL,
    partner_user_id TEXT NOT NULL, partner_name TEXT, allowed_tools TEXT, enabled INTEGER DEFAULT 1,
    linked_by TEXT, linked_at TEXT, updated_at TEXT, PRIMARY KEY (group_jid, partner_id)
  );
`);
const seedLink = seed.prepare(`INSERT INTO group_partner_links
  (group_jid, conversation_id, brand_id, partner_id, partner_user_id, linked_at, updated_at)
  VALUES (?, ?, 'turbo_station', ?, '', ?, ?)`);
seedLink.run('old@g.us', 'conv_old', 'legacy', '2026-01-01', '2026-01-01');
seedLink.run('new@g.us', 'conv_new', 'legacy', '2026-02-01', '2026-02-01');
seedLink.run('solo@g.us', 'conv_solo', 'solo', '2026-01-01', '2026-01-01');
seed.close();

process.env.SUPPORT_COPILOT_DB_PATH = dbPath;
const express = require('express');
const supertest = require('supertest');
const { db, nowIso } = require('../lib/db');

const app = express();
app.use(express.json());
app.use('/', require('../routes/groups'));
const api = supertest(app);

for (const id of ['conv_old', 'conv_new', 'conv_solo', 'conv_a', 'conv_b', 'conv_c']) {
  db.prepare(`INSERT INTO conversations (id, brand_id, channel, customer_phone, status, created_at, updated_at)
    VALUES (?, 'turbo_station', 'whatsapp-group', ?, 'open', ?, ?)`)
    .run(id, `${id.replace('conv_', '')}@g.us`, nowIso(), nowIso());
}

after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
});

const link = (conv, body = {}, partnerId = 'p1') =>
  api.put(`/${conv}/link`).send({ partnerId, ...body }).expect(200);

async function target(purpose, partnerId = 'p1') {
  const query = purpose ? `&purpose=${purpose}` : '';
  const res = await api.get(`/by-partner?partnerId=${partnerId}&brandId=turbo_station${query}`);
  return res.status === 200 ? res.body.conversationId : res.status;
}

async function purposesOf(conv, partnerId = 'p1') {
  const res = await api.get(`/${conv}/link`).expect(200);
  const found = res.body.links.find((l) => l.partnerId === partnerId);
  return { reports: found.receivesReports, alerts: found.receivesAlerts };
}

describe('migrating links saved before purposes existed', () => {
  test('a single group keeps receiving both', async () => {
    assert.equal(await target('reports', 'solo'), 'conv_solo');
    assert.equal(await target('alerts', 'solo'), 'conv_solo');
  });

  test('with two groups only the most recently saved one receives, as before', async () => {
    assert.equal(await target('reports', 'legacy'), 'conv_new');
    assert.equal(await target('alerts', 'legacy'), 'conv_new');
    assert.deepEqual(await purposesOf('conv_old', 'legacy'), { reports: false, alerts: false });
  });
});

describe('linking and routing', () => {
  beforeEach(() => db.prepare("DELETE FROM group_partner_links WHERE partner_id = 'p1'").run());

  test('the first linked group receives both', async () => {
    await link('conv_a');
    assert.deepEqual(await purposesOf('conv_a'), { reports: true, alerts: true });
  });

  test('linking another group without saying why moves nothing', async () => {
    await link('conv_a');
    await link('conv_b');
    assert.equal(await target('reports'), 'conv_a');
    assert.equal(await target('alerts'), 'conv_a');
    assert.deepEqual(await purposesOf('conv_b'), { reports: false, alerts: false });
  });

  test('assigning a purpose moves it from the group that held it', async () => {
    await link('conv_a');
    await link('conv_b', { receivesReports: false, receivesAlerts: true });
    assert.equal(await target('reports'), 'conv_a');
    assert.equal(await target('alerts'), 'conv_b');
    assert.deepEqual(await purposesOf('conv_a'), { reports: true, alerts: false });
  });

  test('saving a group again without purposes keeps them', async () => {
    await link('conv_a');
    await link('conv_b', { receivesReports: false, receivesAlerts: true });
    await link('conv_a', { allowedTools: ['list_stations'] });
    await link('conv_b', { allowedTools: [] });
    assert.equal(await target('reports'), 'conv_a');
    assert.equal(await target('alerts'), 'conv_b');
  });

  test('a lookup without purpose answers the reports group', async () => {
    await link('conv_a');
    await link('conv_b', { receivesAlerts: true });
    assert.equal(await target(undefined), 'conv_a');
  });

  test('unlinking the alerts group does not hand its alerts to another group', async () => {
    await link('conv_a');
    await link('conv_b', { receivesReports: false, receivesAlerts: true });
    await api.delete('/conv_b/link?partnerId=p1').expect(200);
    assert.equal(await target('alerts'), 404);
    assert.equal(await target('reports'), 'conv_a');
  });

  test('a group that receives nothing takes the unheld purposes when saved again', async () => {
    await link('conv_a');
    await link('conv_b');
    await api.delete('/conv_a/link?partnerId=p1').expect(200);
    assert.equal(await target('reports'), 404);
    await link('conv_b');
    assert.equal(await target('reports'), 'conv_b');
    assert.equal(await target('alerts'), 'conv_b');
  });

  test('a group explicitly set to receive nothing stays that way', async () => {
    await link('conv_c', { receivesReports: false, receivesAlerts: false });
    assert.equal(await target('reports'), 404);
    assert.equal(await target('alerts'), 404);
  });

  test('partners sharing a group keep independent purposes', async () => {
    await link('conv_a');
    await link('conv_a', {}, 'p2');
    await link('conv_b', { receivesReports: false, receivesAlerts: true });
    assert.equal(await target('alerts', 'p2'), 'conv_a');
    await api.delete('/conv_a/link?partnerId=p2').expect(200);
  });

  test('moving a link to another brand does not carry its purposes over a holder', async () => {
    await link('conv_a', { brandId: 'other_brand' });
    await link('conv_b');
    await link('conv_b', { brandId: 'other_brand' });
    assert.deepEqual(await purposesOf('conv_b'), { reports: false, alerts: false });
    const res = await api.get('/by-partner?partnerId=p1&brandId=other_brand&purpose=reports').expect(200);
    assert.equal(res.body.conversationId, 'conv_a');
  });

  test('rejects an unknown purpose and non-boolean flags', async () => {
    await api.get('/by-partner?partnerId=p1&purpose=finance').expect(400);
    await api.put('/conv_a/link').send({ partnerId: 'p1', receivesReports: 'no' }).expect(400);
  });
});
