/**
 * Database Layer — Support Copilot
 *
 * SQLite connection + schema + prepared statements.
 * @module lib/db
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { DB_PATH, LOG_TAG } = require('./constants');

// Ensure directory exists
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

let db;
try {
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  console.log(`${LOG_TAG} Database connected: ${DB_PATH}`);
} catch (err) {
  console.error(`${LOG_TAG} Failed to connect to database:`, err.message);
  process.exit(1);
}

// ─── Schema ──────────────────────────────────────────────────────────────────

try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS brands (
      id TEXT PRIMARY KEY,
      name TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      external_user_id TEXT,
      external_conversation_id TEXT,
      customer_phone TEXT,
      customer_name TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      assigned_agent_id TEXT,
      priority TEXT NOT NULL DEFAULT 'normal',
      last_message_at TEXT,
      last_inbound_at TEXT,
      last_outbound_at TEXT,
      unread_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      direction TEXT NOT NULL,
      source TEXT NOT NULL,
      body TEXT NOT NULL,
      raw_body TEXT,
      author_id TEXT,
      external_message_id TEXT,
      provider_timestamp TEXT,
      quoted_message_id TEXT,
      quoted_sender_id TEXT,
      mentioned_jids_json TEXT,
      is_forwarded INTEGER NOT NULL DEFAULT 0,
      forwarding_score INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS suggestions (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      suggestion_text TEXT NOT NULL,
      model_name TEXT,
      source_message_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      decided_by TEXT,
      decided_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      conversation_id TEXT,
      action TEXT NOT NULL,
      actor_user_id TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_conv_brand_updated ON conversations (brand_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_msg_conv_created ON messages (conversation_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_msg_external_id ON messages (external_message_id);
    CREATE INDEX IF NOT EXISTS idx_sug_conv_created ON suggestions (conversation_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_conv_phone ON conversations (customer_phone);
  `);
  console.log(`${LOG_TAG} Schema ready (brands, conversations, messages, suggestions, audit_log)`);
} catch (err) {
  console.error(`${LOG_TAG} Failed to initialise schema:`, err.message);
  process.exit(1);
}

// ─── Migrations ──────────────────────────────────────────────────────────────

function safeAddColumn(table, column, type) {
  try {
    const cols = db.prepare(`PRAGMA table_info('${table}')`).all().map(r => r.name);
    if (!cols.includes(column)) {
      db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
      console.log(`${LOG_TAG} Migration: added ${table}.${column}`);
    }
  } catch (err) {
    console.warn(`${LOG_TAG} Migration warning (${table}.${column}):`, err.message);
  }
}

// Staff toggle
safeAddColumn('conversations', 'is_staff', 'INTEGER DEFAULT 0');
// Escalation flow
safeAddColumn('conversations', 'escalated_at', 'TEXT DEFAULT NULL');
safeAddColumn('conversations', 'escalated_to', 'TEXT DEFAULT NULL');
// Learning from edits
safeAddColumn('suggestions', 'edited_text', 'TEXT DEFAULT NULL');
safeAddColumn('suggestions', 'source_message_id', 'TEXT DEFAULT NULL');
try {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_suggestions_source_message ON suggestions(source_message_id) WHERE source_message_id IS NOT NULL');
} catch (err) {
  console.warn(`${LOG_TAG} suggestions source-message migration:`, err.message);
}

// Session context tracking — remembers what was sent to the agent to avoid repeating
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_context (
      conversation_id TEXT PRIMARY KEY,
      last_msg_index INTEGER NOT NULL DEFAULT 0,
      context_hash TEXT,
      last_sent_at TEXT,
      full_context_sent INTEGER NOT NULL DEFAULT 0,
      compacted_at TEXT DEFAULT NULL
    );
  `);
} catch (err) {
  console.warn(`${LOG_TAG} session_context migration:`, err.message);
}
safeAddColumn('session_context', 'compacted_at', 'TEXT DEFAULT NULL');
safeAddColumn('session_context', 'compaction_summary', 'TEXT DEFAULT NULL');

// Security validation
safeAddColumn('conversations', 'pending_validation_phone', 'TEXT DEFAULT NULL');
safeAddColumn('conversations', 'pending_validation_code', 'TEXT DEFAULT NULL');

// LID <-> phone dedup: comma-separated list of alternate identifiers for the
// same customer (must exist before the findConvByAlias/findDuplicateConv
// prepared statements below, which reference this column).
safeAddColumn('conversations', 'phone_aliases', 'TEXT DEFAULT NULL');

// Conversation tags: comma-separated list, set via PATCH /:id/tags
// (routes/conversations.js) and auto-tag [TAGS:...] parsing (lib/copilot.js).
safeAddColumn('conversations', 'tags', 'TEXT DEFAULT NULL');

// Message delivery status: pending/sent/failed, written by every outbound-send
// call site (routes/conversations.js, routes/ingest-evolution.js).
safeAddColumn('messages', 'delivery_status', 'TEXT DEFAULT NULL');

// Media reference ({media_type, mimetype, url, filename, caption}), written by
// routes/ingest-evolution.js and routes/conversations.js since the media
// pipeline shipped — but the column only ever existed in prod via an ad-hoc
// ALTER; fresh DBs lacked it (same class of gap as phone_aliases/tags above).
safeAddColumn('messages', 'media_json', 'TEXT DEFAULT NULL');
// Stable group-participant/phone identity. Display names are not authorization.
safeAddColumn('messages', 'sender_id', 'TEXT DEFAULT NULL');
safeAddColumn('messages', 'sender_name', 'TEXT DEFAULT NULL');
// Structured WhatsApp context used by the station investigator. The visible
// body stays backward-compatible; raw_body avoids reparsing the group prefix.
safeAddColumn('messages', 'raw_body', 'TEXT DEFAULT NULL');
safeAddColumn('messages', 'provider_timestamp', 'TEXT DEFAULT NULL');
safeAddColumn('messages', 'quoted_message_id', 'TEXT DEFAULT NULL');
safeAddColumn('messages', 'quoted_sender_id', 'TEXT DEFAULT NULL');
safeAddColumn('messages', 'mentioned_jids_json', 'TEXT DEFAULT NULL');
safeAddColumn('messages', 'is_forwarded', 'INTEGER NOT NULL DEFAULT 0');
safeAddColumn('messages', 'forwarding_score', 'INTEGER NOT NULL DEFAULT 0');

// Copilot settings — per-brand configuration for the AI assistant
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS copilot_settings (
      brand_id TEXT PRIMARY KEY,
      tone_rules TEXT,
      business_info TEXT,
      quick_replies_json TEXT,
      updated_at TEXT NOT NULL
    );
  `);
} catch (err) {
  console.warn(`${LOG_TAG} copilot_settings migration:`, err.message);
}
safeAddColumn('copilot_settings', 'auto_suggest', 'INTEGER DEFAULT 0');
safeAddColumn('copilot_settings', 'auto_respond', 'INTEGER DEFAULT 0');
safeAddColumn('copilot_settings', 'auto_suggest_groups', 'INTEGER DEFAULT 1');
// Style profile mined from real operator replies (bot calibration)
safeAddColumn('copilot_settings', 'style_profile', 'TEXT DEFAULT NULL');
safeAddColumn('copilot_settings', 'suggestion_backend', 'TEXT DEFAULT NULL'); // agent|claude-cli|openrouter (null=agent)
// Auto-respond gradual rollout (phase 4) — all default to fail-closed:
// percent 0 + empty allowlist means nothing is auto-sent even if auto_respond=1.
safeAddColumn('copilot_settings', 'auto_respond_allowlist', 'TEXT DEFAULT NULL');
safeAddColumn('copilot_settings', 'auto_respond_percent', 'INTEGER DEFAULT 0');
safeAddColumn('copilot_settings', 'auto_respond_business_hours', 'TEXT DEFAULT NULL');
safeAddColumn('copilot_settings', 'triage_mode', 'TEXT DEFAULT NULL'); // off|shadow|send (null=off), see lib/triage.js
safeAddColumn('copilot_settings', 'triage_team_hours', 'TEXT DEFAULT NULL');

// Shadow mode (bot calibration): pairs a silently-generated suggestion with
// what the operator actually sent, so we can measure how close the bot is to
// the real support style before enabling auto_respond.
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shadow_comparisons (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      brand_id TEXT,
      suggestion_id TEXT NOT NULL,
      suggestion_text TEXT NOT NULL,
      operator_text TEXT NOT NULL,
      model_name TEXT,
      suggestion_created_at TEXT,
      operator_replied_at TEXT,
      created_at TEXT NOT NULL
    );
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_shadow_conv ON shadow_comparisons(conversation_id);');
} catch (err) {
  console.warn(`${LOG_TAG} shadow_comparisons migration:`, err.message);
}
// LLM-judge columns (filled later by scripts/judge-shadow.js)
safeAddColumn('shadow_comparisons', 'judge_score', 'INTEGER DEFAULT NULL');
safeAddColumn('shadow_comparisons', 'judge_verdict', 'TEXT DEFAULT NULL');
safeAddColumn('shadow_comparisons', 'judged_at', 'TEXT DEFAULT NULL');

// Group -> partner link + captured group participants (Phase 2)
// 2026-06-10: a group may be linked to MULTIPLE partners (e.g. Arena group has
// Luan + Damião) — PK is now (group_jid, partner_id). The old single-link table
// (PK group_jid) was empty in prod, so dropping it loses nothing.
try {
  const pkCols = db.prepare(`PRAGMA table_info('group_partner_links')`).all()
    .filter(c => c.pk > 0).map(c => c.name);
  if (pkCols.length === 1 && pkCols[0] === 'group_jid') {
    db.exec('DROP TABLE group_partner_links');
    console.log(`${LOG_TAG} Migration: recreated group_partner_links with (group_jid, partner_id) PK`);
  }
} catch (err) {
  console.warn(`${LOG_TAG} group_partner_links PK migration:`, err.message);
}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS group_partner_links (
      group_jid TEXT NOT NULL,
      conversation_id TEXT,
      brand_id TEXT,
      partner_id TEXT NOT NULL,
      partner_user_id TEXT NOT NULL,
      partner_name TEXT,
      allowed_tools TEXT,
      enabled INTEGER DEFAULT 1,
      linked_by TEXT,
      linked_at TEXT,
      updated_at TEXT,
      PRIMARY KEY (group_jid, partner_id)
    );
    CREATE TABLE IF NOT EXISTS group_participants (
      group_jid TEXT NOT NULL,
      phone TEXT NOT NULL,
      name TEXT,
      msg_count INTEGER DEFAULT 0,
      first_seen_at TEXT,
      last_seen_at TEXT,
      PRIMARY KEY (group_jid, phone)
    );
  `);
} catch (err) {
  console.warn(`${LOG_TAG} group link/participant migration:`, err.message);
}

// Purposes: which linked group gets a partner's reports and which gets its
// alerts. Before them, the most recently saved link received everything, so the
// backfill leaves both purposes on that link only and routing does not change.
// One transaction: a failure leaves no half-migrated table behind.
try {
  const columns = db.prepare(`PRAGMA table_info('group_partner_links')`).all().map(c => c.name);
  if (!columns.includes('receives_reports')) {
    db.transaction(() => {
      db.exec(`
        ALTER TABLE group_partner_links ADD COLUMN receives_reports INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE group_partner_links ADD COLUMN receives_alerts INTEGER NOT NULL DEFAULT 0;
        UPDATE group_partner_links SET receives_reports = 1, receives_alerts = 1
        WHERE rowid IN (
          SELECT rowid FROM (
            SELECT rowid, ROW_NUMBER() OVER (
              PARTITION BY partner_id, brand_id ORDER BY updated_at DESC
            ) AS position
            FROM group_partner_links
          ) WHERE position = 1
        );
      `);
    })();
    console.log(`${LOG_TAG} Migration: added group_partner_links purposes`);
  }
} catch (err) {
  console.warn(`${LOG_TAG} group link purpose migration:`, err.message);
}

// Copilot learned rules — extracted from operator edits to suggestions
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS copilot_learned_rules (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      rule_text TEXT NOT NULL,
      example_original TEXT,
      example_edited TEXT,
      source_suggestion_id TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL
    );
  `);
} catch (err) {
  console.warn(`${LOG_TAG} copilot_learned_rules migration:`, err.message);
}
safeAddColumn('copilot_learned_rules', 'scope', "TEXT DEFAULT 'all'");

// Knowledge documents — per-brand knowledge base managed from the dashboard
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS copilot_knowledge_docs (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      title TEXT NOT NULL,
      slug TEXT NOT NULL,
      content TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(brand_id, slug)
    );
  `);
} catch (err) {
  console.warn(`${LOG_TAG} copilot_knowledge_docs migration:`, err.message);
}

// Conversation outcomes — one row per close event, classifying how the
// conversation ended (resolved by bot/operator, escalated, unresolved,
// abandoned, spam) plus a root-cause + suggested fix for the non-resolved
// ones. Feeds the "Desfechos" support metrics tab.
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_outcomes (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      closed_by TEXT NOT NULL,
      root_cause TEXT,
      analysis TEXT,
      suggestion TEXT,
      model_name TEXT,
      created_at TEXT NOT NULL
    );
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_outcome_conv ON conversation_outcomes(conversation_id);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_outcome_brand_created ON conversation_outcomes(brand_id, created_at DESC);');
} catch (err) {
  console.warn(`${LOG_TAG} conversation_outcomes migration:`, err.message);
}

// PIX receipt extractions — one row per media message the receipts endpoint
// (routes/groups.js GET /receipts) has vision-read, so each file is read at
// most once (plus capped retries on transient errors). Stores ONLY the
// financial validation fields (amount in cents + transaction ref) — never
// payer/payee names or any other receipt content (LGPD).
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS receipt_extractions (
      message_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      status TEXT NOT NULL,
      amount_cents INTEGER,
      receipt_ref TEXT,
      model TEXT,
      attempts INTEGER NOT NULL DEFAULT 1,
      extracted_at TEXT NOT NULL
    );
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_receipt_extractions_conv ON receipt_extractions(conversation_id);');
} catch (err) {
  console.warn(`${LOG_TAG} receipt_extractions migration:`, err.message);
}

// Contador outbox + daily-run ledger. Incoming webhooks only enqueue work;
// network/model calls run outside the request and can be retried safely.
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS contador_jobs (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      group_jid TEXT NOT NULL,
      instance TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      last_error TEXT,
      reply_status TEXT,
      reply_external_message_id TEXT,
      model_waits INTEGER NOT NULL DEFAULT 0,
      last_model_wait_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_contador_jobs_due
      ON contador_jobs(status, next_attempt_at, created_at);

    CREATE TABLE IF NOT EXISTS contador_daily_runs (
      run_date TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- Rotina de regularização: o Contador varre os meses passados, deriva o
    -- que ainda falta das próprias tools e cobra no grupo até a lacuna sumir.
    -- Uma linha por rodada de cobrança; a lacuna some sozinha quando o
    -- lançamento entra, então não existe "resolver" manual.
    -- Memoria duravel do Contador: o que o grupo ensina sobre o negocio
    -- ("HB Center e da Decathlon", "as estacoes de Goiania quem cuida e a
    -- Prime"). Injetado em todo prompt, para ele nao reperguntar o que ja
    -- foi dito. Fato errado se corrige marcando status='revogado'.
    -- Perguntas que o Contador precisa fazer e que NAO dao para derivar das
    -- tools (quanto cada fornecedor cobra de desagio, faturas que so existem
    -- no papel). Ele repete na cobranca ate alguem responder; a resposta vira
    -- fato em contador_fatos e a pergunta e encerrada.
    CREATE TABLE IF NOT EXISTS contador_perguntas_abertas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pergunta TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'aberta',
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS contador_fatos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fato TEXT NOT NULL UNIQUE,
      categoria TEXT NOT NULL DEFAULT 'geral',
      origem_message_id TEXT,
      status TEXT NOT NULL DEFAULT 'ativo',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contador_regularizacao_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asked_at TEXT NOT NULL,
      gaps_fingerprint TEXT NOT NULL,
      gaps_json TEXT NOT NULL,
      status TEXT NOT NULL,
      last_error TEXT
    );

    CREATE TABLE IF NOT EXISTS contador_monthly_runs (
      run_month TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
} catch (err) {
  console.warn(`${LOG_TAG} contador migrations:`, err.message);
}
safeAddColumn('contador_jobs', 'reply_status', 'TEXT DEFAULT NULL');
safeAddColumn('contador_jobs', 'reply_external_message_id', 'TEXT DEFAULT NULL');
safeAddColumn('contador_jobs', 'model_waits', 'INTEGER NOT NULL DEFAULT 0');
safeAddColumn('contador_jobs', 'last_model_wait_at', 'TEXT DEFAULT NULL');
safeAddColumn('contador_monthly_runs', 'next_attempt_at', 'TEXT DEFAULT NULL');
try {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_contador_monthly_runs_due
    ON contador_monthly_runs(status, next_attempt_at, run_month);`);
} catch (err) {
  console.warn(`${LOG_TAG} contador monthly retry index migration:`, err.message);
}

// Personal, operator-approved financial classifications. These tables never
// move money or create accounting entries: they retain the immutable proposal,
// its one-use confirmation and the resulting local classification marker. The
// feature is separately opt-in and defaults off.
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS contador_financial_proposals (
      id TEXT PRIMARY KEY,
      proposal_code TEXT NOT NULL UNIQUE,
      source_message_id TEXT NOT NULL UNIQUE,
      source_conversation_id TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      source_sender_id TEXT,
      operator_jid TEXT NOT NULL,
      instance TEXT NOT NULL,
      action_type TEXT NOT NULL,
      action_payload_json TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      send_attempts INTEGER NOT NULL DEFAULT 0,
      execution_attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      outbound_message_id TEXT,
      confirmation_message_id TEXT UNIQUE,
      confirmed_by TEXT,
      expires_at TEXT NOT NULL,
      sent_at TEXT,
      confirmed_at TEXT,
      rejected_at TEXT,
      executed_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_contador_financial_proposals_due
      ON contador_financial_proposals(status, next_attempt_at, created_at);

    CREATE TABLE IF NOT EXISTS contador_financial_classifications (
      source_message_id TEXT PRIMARY KEY,
      proposal_id TEXT NOT NULL UNIQUE,
      brand_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      action_payload_json TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      classified_by TEXT NOT NULL,
      classified_at TEXT NOT NULL
    );
  `);
} catch (err) {
  console.warn(`${LOG_TAG} contador financial approval migrations:`, err.message);
}
safeAddColumn('contador_financial_proposals', 'send_attempts', 'INTEGER NOT NULL DEFAULT 0');
safeAddColumn('contador_financial_proposals', 'execution_attempts', 'INTEGER NOT NULL DEFAULT 0');

// One paid media classification per inbound message, plus a durable delivery
// outbox to the Next.js action/review boundary. Neither table stores the media.
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_media_analyses (
      message_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      model TEXT,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      estimated_cost_usd REAL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 1,
      analyzed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_media_brand_at ON agent_media_analyses(brand_id, analyzed_at DESC);

    CREATE TABLE IF NOT EXISTS agent_media_jobs (
      message_id TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      last_error TEXT,
      fallback_applied_at TEXT,
      model_waits INTEGER NOT NULL DEFAULT 0,
      last_model_wait_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_media_jobs_due
      ON agent_media_jobs(status, next_attempt_at, created_at);

    CREATE TABLE IF NOT EXISTS agent_event_outbox (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      last_error TEXT,
      response_status INTEGER,
      response_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_outbox_due ON agent_event_outbox(status, next_attempt_at);
  `);
} catch (err) {
  console.warn(`${LOG_TAG} agent router migration:`, err.message);
}
safeAddColumn('agent_media_jobs', 'fallback_applied_at', 'TEXT DEFAULT NULL');
safeAddColumn('agent_media_jobs', 'model_waits', 'INTEGER NOT NULL DEFAULT 0');
safeAddColumn('agent_media_jobs', 'last_model_wait_at', 'TEXT DEFAULT NULL');

// Durable, idempotent orchestration for explicit @mention station requests.
// Raw chat text is not copied here: only the structured context fingerprint,
// message references and bounded result returned by Next are retained.
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS station_investigation_jobs (
      message_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      group_jid TEXT NOT NULL,
      instance TEXT NOT NULL,
      context_fingerprint TEXT,
      context_message_ids_json TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      quota_reserved_at TEXT,
      next_attempt_at TEXT NOT NULL,
      last_error TEXT,
      decision TEXT,
      confidence TEXT,
      station_ids_json TEXT,
      result_json TEXT,
      ack_sent_at TEXT,
      ack_external_message_id TEXT,
      response_sent_at TEXT,
      response_external_message_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_station_investigation_jobs_due
      ON station_investigation_jobs(status, next_attempt_at, created_at);
  `);
} catch (err) {
  console.warn(`${LOG_TAG} station investigator migration:`, err.message);
}
safeAddColumn('station_investigation_jobs', 'quota_reserved_at', 'TEXT DEFAULT NULL');

// Partner assistant (Hermes `parceiro`): one durable job per WhatsApp message
// that mentioned the support number in an allowlisted partner group.
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS partner_assistant_jobs (
      message_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      group_jid TEXT NOT NULL,
      instance TEXT NOT NULL,
      auto_send INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'claimed',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      last_error TEXT,
      review_id TEXT,
      response_external_message_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_partner_assistant_jobs_due
      ON partner_assistant_jobs(status, next_attempt_at);
  `);
} catch (err) {
  console.warn(`${LOG_TAG} partner assistant migration:`, err.message);
}

// Shadow triage: durable at-most-once reservation, separate from reply jobs.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS partner_assistant_triage (
    message_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    brand_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
} catch (err) {
  console.warn(`${LOG_TAG} partner triage migration:`, err.message);
}

// Daily partner profile job: per-group watermark and one row per Brasília day.
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS partner_profile_runs (
      conversation_id TEXT PRIMARY KEY,
      last_message_at TEXT,
      last_run_at TEXT NOT NULL,
      last_status TEXT NOT NULL,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS partner_profile_daily (
      run_date TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      summary_json TEXT
    );
  `);
} catch (err) {
  console.warn(`${LOG_TAG} partner profile migration:`, err.message);
}
// Watermark of the dashboard chat turns already folded into the profiles.
safeAddColumn('partner_profile_runs', 'last_dashboard_at', 'TEXT');
try {
  const backfilled = db.prepare(`UPDATE station_investigation_jobs
    SET quota_reserved_at = created_at
    WHERE quota_reserved_at IS NULL AND status <> 'claimed'`).run();
  if (backfilled.changes > 0) {
    console.log(`${LOG_TAG} Migration: backfilled ${backfilled.changes} station quota reservation(s)`);
  }
} catch (err) {
  console.warn(`${LOG_TAG} station investigator quota migration:`, err.message);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function nowIso() { return new Date().toISOString(); }

function randomId(prefix) {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

function normalizePhone(phone) {
  return (phone || '').replace(/\D/g, '').trim();
}

// ─── Prepared Statements ─────────────────────────────────────────────────────

const stmts = {
  listConversations: db.prepare(
    `SELECT c.*,
       (SELECT m.body FROM messages m WHERE m.conversation_id = c.id ORDER BY datetime(m.created_at) DESC LIMIT 1) AS last_message_preview
     FROM conversations c WHERE c.brand_id = ? ORDER BY datetime(COALESCE(c.last_message_at, c.updated_at)) DESC`
  ),
  getConversation: db.prepare(
    `SELECT * FROM conversations WHERE id = ?`
  ),
  listMessages: db.prepare(
    `SELECT * FROM messages WHERE conversation_id = ? ORDER BY datetime(created_at) ASC`
  ),
  countMessages: db.prepare(
    `SELECT COUNT(*) as total FROM messages WHERE conversation_id = ?`
  ),
  listMessagesPaginated: db.prepare(
    `SELECT * FROM (
       SELECT * FROM messages WHERE conversation_id = ? ORDER BY datetime(created_at) DESC LIMIT ? OFFSET ?
     ) sub ORDER BY datetime(created_at) ASC`
  ),
  listSuggestions: db.prepare(
    `SELECT * FROM suggestions WHERE conversation_id = ? ORDER BY datetime(created_at) ASC`
  ),
  getSuggestion: db.prepare(
    `SELECT * FROM suggestions WHERE id = ?`
  ),
  listAuditLog: db.prepare(
    `SELECT * FROM audit_log WHERE conversation_id = ? ORDER BY datetime(created_at) ASC`
  ),
  findConvByPhone: db.prepare(
    `SELECT * FROM conversations WHERE channel = 'whatsapp' AND customer_phone = ? LIMIT 1`
  ),
  findConvByAlias: db.prepare(
    `SELECT * FROM conversations WHERE channel = 'whatsapp' AND (',' || phone_aliases || ',') LIKE ('%,' || ? || ',%') LIMIT 1`
  ),
  // Unified: find by phone OR alias (fixes LID ↔ phone dedup)
  // NOTE: brand-agnostic — phone uniquely identifies a customer regardless of brand_id.
  findConvByPhoneOrAlias: db.prepare(
    `SELECT * FROM conversations
     WHERE channel = 'whatsapp'
     AND (customer_phone = ? OR (',' || phone_aliases || ',') LIKE ('%,' || ? || ',%'))
     LIMIT 1`
  ),
  findMsgByExternalId: db.prepare(
    `SELECT id, created_at as createdAt FROM messages WHERE conversation_id = ? AND brand_id = ? AND external_message_id = ? LIMIT 1`
  ),
  // Learning: recent approved/edited suggestions for prompt injection
  recentApprovedSuggestions: db.prepare(
    `SELECT s.suggestion_text, s.status, s.edited_text
     FROM suggestions s
     JOIN conversations c ON s.conversation_id = c.id
     WHERE s.brand_id = ? AND s.status IN ('accepted', 'edited')
     AND (c.is_staff IS NULL OR c.is_staff = 0)
     ORDER BY datetime(s.decided_at) DESC
     LIMIT ?`
  ),
  // Other conversations from the same phone (for multi-session awareness)
  otherConvsByPhone: db.prepare(
    `SELECT id, status, created_at, last_message_at,
       (SELECT COUNT(*) FROM messages WHERE conversation_id = c.id) as msg_count
     FROM conversations c
     WHERE customer_phone = ? AND id != ?
     ORDER BY datetime(created_at) DESC
     LIMIT 5`
  ),
  // Find a duplicate conversation with the same phone or alias (for auto-merge)
  // Excludes the given conversation ID to avoid self-match
  // NOTE: brand-agnostic — phone uniquely identifies a customer regardless of brand_id.
  findDuplicateConv: db.prepare(
    `SELECT * FROM conversations
     WHERE channel = 'whatsapp' AND id != ?
     AND (customer_phone = ? OR (',' || phone_aliases || ',') LIKE ('%,' || ? || ',%'))
     LIMIT 1`
  ),
  // Session context tracking
  getSessionContext: db.prepare(
    `SELECT * FROM session_context WHERE conversation_id = ?`
  ),
  upsertSessionContext: db.prepare(
    `INSERT INTO session_context (conversation_id, last_msg_index, context_hash, last_sent_at, full_context_sent)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET
       last_msg_index = excluded.last_msg_index,
       context_hash = excluded.context_hash,
       last_sent_at = excluded.last_sent_at,
       full_context_sent = excluded.full_context_sent`
  ),
  // Conversation outcomes
  insertOutcome: db.prepare(
    `INSERT INTO conversation_outcomes
       (id, conversation_id, brand_id, outcome, closed_by, root_cause, analysis, suggestion, model_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ),
  latestOutcomeForConv: db.prepare(
    `SELECT * FROM conversation_outcomes WHERE conversation_id = ? ORDER BY datetime(created_at) DESC LIMIT 1`
  ),
};

/**
 * Merge source conversation into target conversation.
 * Moves all messages, suggestions, and audit logs from source to target.
 * Combines phone numbers and aliases. Deletes the source conversation.
 *
 * @param {string} targetId - The conversation ID to keep
 * @param {string} sourceId - The conversation ID to merge and delete
 * @returns {{ merged: boolean, targetId: string, sourceId: string }} result
 */
function mergeConversations(targetId, sourceId) {
  const target = stmts.getConversation.get(targetId);
  const source = stmts.getConversation.get(sourceId);
  if (!target || !source) return { merged: false, targetId, sourceId, reason: 'not_found' };
  if (target.id === source.id) return { merged: false, targetId, sourceId, reason: 'same_conversation' };

  const now = nowIso();
  db.transaction(() => {
    // Move messages
    db.prepare('UPDATE messages SET conversation_id = ? WHERE conversation_id = ?')
      .run(target.id, source.id);
    // Move suggestions
    db.prepare('UPDATE suggestions SET conversation_id = ? WHERE conversation_id = ?')
      .run(target.id, source.id);
    // Move audit log
    db.prepare('UPDATE audit_log SET conversation_id = ? WHERE conversation_id = ?')
      .run(target.id, source.id);
    // Merge phone info: prefer the real phone number
    if (source.customer_phone && !target.customer_phone) {
      db.prepare('UPDATE conversations SET customer_phone = ? WHERE id = ?')
        .run(source.customer_phone, target.id);
    }
    if (source.customer_name && !target.customer_name) {
      db.prepare('UPDATE conversations SET customer_name = ? WHERE id = ?')
        .run(source.customer_name, target.id);
    }
    // Profile pic: keep whichever exists
    if (source.profile_pic_url && !target.profile_pic_url) {
      db.prepare('UPDATE conversations SET profile_pic_url = ? WHERE id = ?')
        .run(source.profile_pic_url, target.id);
    }
    // Merge aliases — combine all known identifiers
    const allAliases = new Set();
    if (target.phone_aliases) target.phone_aliases.split(',').forEach(a => allAliases.add(a));
    if (source.phone_aliases) source.phone_aliases.split(',').forEach(a => allAliases.add(a));
    if (source.customer_phone) allAliases.add(source.customer_phone);
    if (target.customer_phone) allAliases.add(target.customer_phone);
    // Remove the primary phone from aliases (it's already in customer_phone)
    const primaryPhone = target.customer_phone || source.customer_phone;
    if (primaryPhone) allAliases.delete(primaryPhone);
    const mergedAliases = [...allAliases].filter(Boolean).join(',') || null;
    db.prepare('UPDATE conversations SET phone_aliases = ?, updated_at = ? WHERE id = ?')
      .run(mergedAliases, now, target.id);
    // Delete source conversation
    db.prepare('DELETE FROM conversations WHERE id = ?').run(source.id);
    // Audit
    db.prepare(`INSERT INTO audit_log (id, brand_id, conversation_id, action, actor_user_id, metadata_json, created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(randomId('audit'), target.brand_id, target.id, 'support.auto_merge', null, JSON.stringify({ merged_from: source.id, source_phone: source.customer_phone, source_aliases: source.phone_aliases }), now);
  })();

  return { merged: true, targetId: target.id, sourceId: source.id };
}

module.exports = { db, stmts, nowIso, randomId, normalizePhone, mergeConversations };
