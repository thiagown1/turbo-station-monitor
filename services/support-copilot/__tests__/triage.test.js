'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTriageReply, triageApplies, parseTeamHours } = require('../lib/triage');

// Tuesday 2026-12-29, 23:00 in São Paulo.
const NIGHT = Date.parse('2026-12-30T02:00:00Z');
const NOON = Date.parse('2026-12-29T15:00:00Z');
const HOURS = JSON.stringify({ start: '08:00', end: '18:00' });

const msg = (direction, body, minutesAgo = 1, extra = {}) => ({ direction, body, created_at: new Date(NIGHT - minutesAgo * 60000).toISOString(), ...extra });
const reply = (messages, extra = {}) => buildTriageReply({ messages, nowMs: NIGHT, ...extra });
const GREETING = 'Agradecemos por entrar em contato com a *Turbo Station*, estamos aqui para te ajudar.';

test('runs only outside the team hours, and never without valid hours', () => {
  const on = { triage_mode: 'shadow', triage_team_hours: HOURS };
  assert.equal(triageApplies(on, NIGHT), true);
  assert.equal(triageApplies(on, NOON), false);
  assert.equal(triageApplies({ ...on, triage_mode: 'off' }, NIGHT), false);
  assert.equal(triageApplies({ ...on, triage_mode: 'typo' }, NIGHT), false);
  assert.equal(triageApplies({ ...on, triage_team_hours: null }, NIGHT), false);
  for (const bad of ['{}', 'x', '{"start":"abc","end":"18:00"}', '{"start":"08:00","end":"18:00","tz":"Nope/Zone"}', '{"start":"08:00","end":"18:00","days":["mon"]}', '{"start":"22:00","end":"06:00"}', '{"start":"08:00","end":"08:00"}', '{"start":"08:00","end":"24:30"}']) {
    assert.equal(parseTeamHours(bad), null, bad);
  }
});

test('asks only for what is missing', () => {
  assert.equal(reply([msg('inbound', 'Quero um estorno')]).text, 'Boa noite! Poderia informar o motivo do estorno e o seu CPF, por gentileza?');
  assert.equal(reply([msg('inbound', 'tem desconto para motorista de app? CPF 123.456.789-09')]).text, 'Boa noite! Poderia me enviar um print da tela de perfil do Uber, por gentileza?');
  assert.equal(reply([msg('inbound', 'o cabo está preso')]).text, 'Boa noite! Em qual estação você está?');
  assert.equal(reply([msg('inbound', 'Olá')]).text, 'Boa noite! Como posso ajudar?');
  assert.equal(reply([msg('inbound', 'o cabo não sai, estou no shopping Metrópole')]), null);
});

test('records the topic on the suggestion', () => {
  assert.equal(reply([msg('inbound', 'não consigo iniciar a recarga')]).model, 'triage:charging');
  assert.equal(reply([msg('inbound', 'como instalar o aplicativo?')]).topic, 'app');
});

test('the automatic greeting does not count as an answer and is not repeated', () => {
  const out = reply([msg('inbound', 'Quero um cupom', 2), msg('outbound', GREETING)]);
  assert.match(out.text, /^Poderia me enviar seu CPF/);
});

test('stays silent when a person should handle it', () => {
  assert.equal(reply([msg('inbound', 'oi', 3), msg('outbound', 'Em qual estação?', 2), msg('inbound', 'Auster')]), null);
  assert.equal(reply([msg('inbound', 'quero falar com um atendente')]), null);
  assert.equal(reply([msg('inbound', 'isso é um absurdo')]), null);
  assert.equal(reply([msg('inbound', 'vou no procon')]), null);
  assert.equal(reply([msg('inbound', 'é um robô?')]), null);
  assert.equal(reply([msg('inbound', 'quero instalar um eletroposto')]), null);
});

test('one triage message per session, a new one after a long silence', () => {
  const messages = [msg('inbound', 'oi')];
  assert.equal(reply(messages, { alreadyTriagedAt: new Date(NIGHT).toISOString() }), null);
  assert.ok(reply(messages, { alreadyTriagedAt: new Date(NIGHT - 7 * 3600000).toISOString() }));
  assert.ok(reply([msg('outbound', 'Deu certo?', 8 * 60), msg('inbound', 'oi')]));
});
