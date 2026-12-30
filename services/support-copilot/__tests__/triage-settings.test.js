'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbPath = path.join(os.tmpdir(), `sc-triage-settings-${process.pid}.sqlite`);
process.env.SUPPORT_COPILOT_DB_PATH = dbPath;
const express = require('express');
const request = require('supertest');
const app = express();
app.use(express.json());
app.use('/', require('../routes/settings'));
const { db } = require('../lib/db');

test.after(() => {
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
});

test('triage defaults to off and rejects values that would be misread', async () => {
  assert.equal((await request(app).get('/brandx')).body.triage_mode, 'off');
  await request(app).put('/brandx').send({ triage_mode: 'on' }).expect(400);
  await request(app).put('/brandx').send({ triage_team_hours: { start: '8h', end: '18:00' } }).expect(400);

  const hours = { days: [1, 2], start: '08:00', end: '18:00' };
  await request(app).put('/brandx').send({ triage_mode: 'shadow', triage_team_hours: hours }).expect(200);
  // A normal settings save must not reset the rollout.
  await request(app).put('/brandx').send({ tone_rules: 'x' }).expect(200);
  const saved = (await request(app).get('/brandx')).body;
  assert.equal(saved.triage_mode, 'shadow');
  assert.deepEqual(saved.triage_team_hours, hours);
});
