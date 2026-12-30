/**
 * Limited triage mode for 1:1 customer support (off by default).
 *
 * The reply is a fixed template in the team's voice: greet, ask for what is
 * missing, stop. No model is called, so it cannot promise a refund, a charge,
 * a credit or a coupon. One triage message per conversation session.
 *
 * Settings (copilot_settings):
 *   triage_mode        'off' (default) | 'shadow' (save only) | 'send'
 *   triage_team_hours  JSON { days?: [0-6], start: "HH:MM", end: "HH:MM", tz? }
 * Triage runs only OUTSIDE the team hours. Missing or invalid hours => never.
 * start must be before end: overnight team windows are not supported.
 * 'send' still passes through the auto-respond gate.
 */
'use strict';

const { withinBusinessHours, detectEscalation } = require('./auto-respond-gate');

const TRIAGE_MODES = Object.freeze(['off', 'shadow', 'send']);
const TRIAGE_SETTING_COLUMNS = Object.freeze(['triage_mode', 'triage_team_hours']);
const SESSION_GAP_MS = 6 * 3600 * 1000;

const AUTO_GREETING = /(agradecemos|obrigado) por entrar em contato/i;
const ASKS_IF_BOT = /(?<![\p{L}])(rob[ôo]|bot|intelig[êe]ncia artificial|atendimento autom[áa]tico|[ée] uma pessoa)(?![\p{L}])/iu;
const CPF = /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/;
const STATION = /\b(esta[çc][ãa]o|posto|ponto de (recarga|conex[ãa]o)|shopping|decathlon|condom[íi]nio)\s+(d[aoe]s?\s+)?(?!(n[ãa]o|est[áa]|de|que|para)\b)[\p{L}\d]{3,}/iu;

// First match wins: the more specific topics come first.
const TOPICS = [
  ['business', /\b(parceri|instalar(?! (o )?(app|aplicativo))|or[çc]amento|comprar|adquirir|solu[çc][õo]es)/i],
  ['refund', /\b(estorn|reembols|devolu|devolver)/i],
  ['coupon', /\b(cupom|desconto|voucher|uber|motorista de app|motorista de aplicativo)/i],
  ['plug', /(plug|cabo|conector).*(preso|travad|n[ãa]o sai|destrav|desconect)|(destrav|desconect|tirar).*(plug|cabo|conector)/i],
  ['payment', /\b(pix|cart[ãa]o|cr[ée]dito|pagamento|saldo|cobran|cobrad)/i],
  ['app', /\b(aplicativo|app|login|senha|cadastr)/i],
  ['charging', /\b(recarg|carreg|inicia|come[çc]a|conect)/i],
  ['station', /\b(esta[çc][ãa]o|offline|sem energia|apagad|funcionando|defeito|quebrad)/i],
];

function parseTeamHours(value) {
  let config = value;
  if (typeof value === 'string') {
    try { config = JSON.parse(value); } catch { return null; }
  }
  const time = /^(([01]?\d|2[0-3]):[0-5]\d|24:00)$/;
  if (!config || !time.test(config.start) || !time.test(config.end)) return null;
  // withinBusinessHours reads start >= end as "never inside", i.e. triage all day.
  const minutes = (hhmm) => hhmm.split(':').reduce((h, m) => h * 60 + Number(m), 0);
  if (minutes(config.start) >= minutes(config.end)) return null;
  if (config.days !== undefined && !(Array.isArray(config.days) && config.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6))) return null;
  if (config.tz !== undefined) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: config.tz }); } catch { return null; }
  }
  return config;
}

function triageMode(settings) {
  return TRIAGE_MODES.includes(settings?.triage_mode) ? settings.triage_mode : 'off';
}

function triageApplies(settings, nowMs) {
  if (triageMode(settings) === 'off') return false;
  const hours = parseTeamHours(settings.triage_team_hours);
  return hours !== null && !withinBusinessHours(hours, nowMs);
}

/** Messages since the last silence longer than SESSION_GAP_MS. */
function currentSession(messages) {
  let start = 0;
  for (let i = 1; i < messages.length; i++) {
    if (Date.parse(messages[i].created_at) - Date.parse(messages[i - 1].created_at) > SESSION_GAP_MS) start = i;
  }
  return messages.slice(start);
}

function salutation(nowMs) {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hourCycle: 'h23' }).format(new Date(nowMs)));
  if (hour >= 5 && hour < 12) return 'Bom dia';
  if (hour >= 12 && hour < 18) return 'Boa tarde';
  return 'Boa noite';
}

function question(topic, { hasCpf, hasImage, hasStation }) {
  const cpf = hasCpf ? null : 'seu CPF';
  const join = (...parts) => parts.filter(Boolean).join(' e ');
  const send = (what) => (what ? `Poderia me enviar ${what}, por gentileza?` : null);
  switch (topic) {
    case 'refund': return `Poderia informar o motivo do estorno${cpf ? ' e o seu CPF' : ''}, por gentileza?`;
    case 'coupon': return send(join(cpf, hasImage ? null : 'um print da tela de perfil do Uber'));
    case 'payment': return send(join(cpf, hasImage ? null : 'um print da cobrança'));
    case 'app': return send(join(cpf, hasImage ? null : 'um print da tela do aplicativo'));
    case 'plug':
    case 'station': return hasStation ? null : 'Em qual estação você está?';
    case 'charging': return [hasStation ? null : 'Em qual estação você está?', hasImage ? null : 'Aparece alguma mensagem no aplicativo ou no carregador?'].filter(Boolean).join(' ') || null;
    default: return 'Como posso ajudar?';
  }
}

/**
 * @returns {{text: string, model: string, topic: string, sessionText: string} | null} null = leave it to a person.
 */
function buildTriageReply({ messages = [], nowMs, alreadyTriagedAt = null }) {
  const session = currentSession(messages);
  if (!session.length) return null;
  if (alreadyTriagedAt && Date.parse(alreadyTriagedAt) >= Date.parse(session[0].created_at)) return null;

  const outbound = session.filter((m) => m.direction === 'outbound');
  const greeted = outbound.some((m) => AUTO_GREETING.test(m.body || ''));
  // Anything sent besides the automatic greeting means the team is already there.
  if (outbound.some((m) => !AUTO_GREETING.test(m.body || ''))) return null;

  const inbound = session.filter((m) => m.direction === 'inbound');
  if (!inbound.length) return null;
  const said = inbound.map((m) => m.body || '').join('\n');
  // Money is left to the gate, which never sends it; the rest stays with a person.
  const escalation = detectEscalation(said, '', []);
  if ((escalation && escalation !== 'financeiro') || ASKS_IF_BOT.test(said)) return null;

  const topic = (TOPICS.find(([, pattern]) => pattern.test(said)) || ['other'])[0];
  if (topic === 'business') return null;
  const ask = question(topic, {
    hasCpf: CPF.test(said),
    hasImage: inbound.some((m) => /\[📷/u.test(m.body || '') || /"media_type":"image"/.test(m.media_json || '')),
    hasStation: STATION.test(said),
  });
  if (!ask) return null;

  // The send gate must judge the whole session, not only the last message.
  return { topic, sessionText: said, model: `triage:${topic}`, text: greeted ? ask : `${salutation(nowMs)}! ${ask}` };
}

module.exports = {
  TRIAGE_MODES,
  TRIAGE_SETTING_COLUMNS,
  parseTeamHours,
  triageMode,
  triageApplies,
  currentSession,
  buildTriageReply,
};
