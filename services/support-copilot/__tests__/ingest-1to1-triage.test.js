'use strict';
// The real 1:1 route in triage mode. Model, Evolution and customer lookup are stubs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

async function runChild() {
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms >= 1500 ? 5 : ms, ...args);
  const stub = (relative, exports) => {
    const file = require.resolve(relative);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
  };
  const calls = { generate: 0, sent: [] };
  stub('../lib/user-data', { resolveCustomerData: async () => null });
  stub('../lib/copilot', { generateSuggestion: async () => { calls.generate += 1; return { text: 'Texto livre do modelo.', model: 'test-model' }; } });
  const noOps = Object.fromEntries(Object.keys(require('../lib/evolution-client')).map((name) => [name, async () => null]));
  stub('../lib/evolution-client', { ...noOps, sendText: async (_i, _p, text) => { calls.sent.push(text); return {}; } });

  const { db } = require('../lib/db');
  const cfg = JSON.parse(process.env.SETTINGS_JSON);
  if (cfg.earlier) {
    const at = new Date(Date.now() - 60000).toISOString();
    db.prepare(`INSERT INTO conversations (id, brand_id, channel, customer_phone, customer_name, status, created_at, updated_at)
                VALUES ('conv_prior', 'brandx', 'whatsapp', '5561999990000', 'Maria', 'open', ?, ?)`).run(at, at);
    db.prepare(`INSERT INTO messages (id, conversation_id, brand_id, direction, source, body, created_at)
                VALUES ('msg_prior', 'conv_prior', 'brandx', 'inbound', 'evolution', ?, ?)`).run(cfg.earlier, at);
  }
  db.prepare(`INSERT INTO copilot_settings (brand_id, auto_suggest, auto_respond, auto_respond_percent, triage_mode, triage_team_hours, updated_at)
              VALUES ('brandx', ?, ?, 100, ?, ?, ?)`)
    .run(cfg.auto_suggest, cfg.auto_respond, cfg.triage_mode, cfg.triage_team_hours, new Date().toISOString());

  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/', require('../routes/ingest-evolution'));
  await require('supertest')(app).post('/').send({
    event: 'messages.upsert', instance: 'inst',
    data: {
      key: { remoteJid: '5561999990000@s.whatsapp.net', fromMe: false, id: '3EB0TRIAGE' },
      pushName: 'Maria', messageType: 'conversation',
      message: { conversation: 'não consigo iniciar a recarga' },
      messageTimestamp: Math.floor(Date.now() / 1000),
    },
  }).expect(201);
  await new Promise((r) => realSetTimeout(r, 1200));
  console.log(`RESULT ${JSON.stringify({ ...calls, suggestions: db.prepare('SELECT model_name, status FROM suggestions').all() })}`);
  process.exit(0);
}

if (process.argv[2] === 'child') {
  runChild().catch((err) => { console.error(err.stack); process.exit(1); });
} else {
  // Team hours that cannot contain "now" (another weekday) or always contain it.
  const OUTSIDE = JSON.stringify({ days: [(new Date().getDay() + 3) % 7], start: '00:00', end: '24:00' });
  const INSIDE = JSON.stringify({ start: '00:00', end: '24:00' });
  const run = (settings) => {
    const dbPath = path.join(os.tmpdir(), `sc-triage-${process.pid}-${Math.random().toString(36).slice(2)}.sqlite`);
    const cfg = { auto_suggest: 0, auto_respond: 1, triage_mode: 'shadow', triage_team_hours: OUTSIDE, ...settings };
    try {
      const stdout = execFileSync(process.execPath, [__filename, 'child'], {
        env: { ...process.env, SUPPORT_COPILOT_DB_PATH: dbPath, EVOLUTION_INSTANCE_MAP: 'inst:brandx', SUPPORT_API_SECRET: '', SETTINGS_JSON: JSON.stringify(cfg) },
        encoding: 'utf8', timeout: 60000,
      });
      return JSON.parse(stdout.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
    } finally {
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
    }
  };

  test('shadow outside team hours: saves a triage suggestion, sends nothing, calls no model', () => {
    const r = run({});
    assert.deepEqual(r.suggestions, [{ model_name: 'triage:charging', status: 'pending' }]);
    assert.deepEqual(r.sent, []);
    assert.equal(r.generate, 0);
  });

  test('send outside team hours: only the template leaves', () => {
    const r = run({ triage_mode: 'send' });
    assert.equal(r.sent.length, 1);
    assert.match(r.sent[0], /Em qual estação você está\?/);
    assert.equal(r.generate, 0);
  });

  test('money said earlier in the session holds the send', () => {
    const r = run({ triage_mode: 'send', earlier: 'há uma cobrança duplicada no cartão' });
    assert.deepEqual(r.suggestions, [{ model_name: 'triage:payment', status: 'pending' }]);
    assert.deepEqual(r.sent, []);
  });

  test('send without the auto-respond master flag sends nothing', () => {
    assert.deepEqual(run({ triage_mode: 'send', auto_respond: 0 }).sent, []);
  });

  test('inside team hours the model may suggest but nothing is auto-sent', () => {
    const r = run({ triage_mode: 'send', auto_suggest: 1, triage_team_hours: INSIDE });
    assert.equal(r.generate, 1);
    assert.deepEqual(r.sent, []);
  });

  test('off: existing behaviour is unchanged', () => {
    const r = run({ triage_mode: null, auto_suggest: 1 });
    assert.deepEqual(r.sent, ['Texto livre do modelo.']);
  });
}
