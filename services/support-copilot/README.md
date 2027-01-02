# Support Copilot Service

Standalone Express + SQLite service for AI-powered WhatsApp support. The
production WhatsApp connection is owned by the sibling `whatsapp-gateway`
service, which uses Baileys directly and exposes an Evolution-compatible local
HTTP contract. There is no external Evolution API process in this deployment.

## Architecture

```
WhatsApp → whatsapp-gateway/Baileys (:3006) → webhook → support-copilot (:3005) → SQLite
                                                      └→ dashboard/API via nginx
```

- **Port**: 3005 (PM2 managed)
- **DB**: `services/../db/support-copilot.sqlite` (dev) or `/var/lib/turbo-station/support-copilot.sqlite` (prod)
- **Auth**: `X-Api-Secret` header (env `SUPPORT_API_SECRET`)
- **Agent routing**: each inbound image/PDF is classified at most once and
  delivered to the dashboard through a durable SQLite outbox. Financial and
  outbound actions begin behind human review. Provider/model outages retain
  affected media and Contador messages in `waiting_model` without consuming the
  per-message failure budget; a single 15-minute probe prevents outage fan-out.

## Routes

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Liveness probe |
| GET | `/api/support/conversations?brand_id=X` | List conversations |
| GET | `/api/support/conversations/:id` | Conversation detail |
| GET | `/api/support/conversations/:id/messages` | Messages list |
| GET | `/api/support/conversations/:id/suggestions` | Suggestions list |
| GET | `/api/support/conversations/:id/context` | Full context (conv + msgs + sug + audit) |
| POST | `/api/support/conversations/:id/messages` | Send operator message (→ WhatsApp via Evolution API) |
| POST | `/api/support/conversations/:id/takeover` | Assign to operator |
| POST | `/api/support/conversations/:id/release` | Unassign |
| POST | `/api/support/conversations/:id/close` | Close conversation |
| PATCH | `/api/support/conversations/:id/priority` | Update priority |
| POST | `/api/support/conversations/:id/suggestions` | Create AI suggestion |
| PATCH | `/api/support/conversations/:id/suggestions/:sid` | Accept/reject suggestion |
| POST | `/api/support/ingest/whatsapp` | Inbound WhatsApp message (generic) |
| POST | `/api/support/ingest/evolution` | Inbound Evolution-compatible webhook from the local Baileys gateway |

## Partner group links: reports and alerts

`/api/support/groups` links WhatsApp groups to partners. A partner can have
several linked groups. Each link says what the group receives:

- `receivesReports`: closing reports, receipts, certificate and fiscal notices;
- `receivesAlerts`: charger alerts.

Rules:

- For one partner and brand, at most one group holds each purpose.
  `PUT /:convId/link` with `true` takes it from the other groups.
- A save that omits a purpose keeps it. A group that receives nothing, a new one
  included, takes only the purposes that no other group holds. So linking
  another group moves nothing.
- `DELETE` hands nothing over. A purpose without a group is not delivered:
  there is no fallback to another group.
- `GET /by-partner?partnerId=&brandId=&purpose=reports|alerts` answers the
  holder, or 404. Without `purpose` it answers the reports group, so an older
  caller never puts a report in an alerts group.

`GET /receipts` still reads every linked group of the partner.

## WhatsApp / Baileys integration

Inbound group replays can enrich a previously stored bare `[unknown]` or
`[messageType]` fallback after a session reset. The adapter repairs its body,
raw text and structured mention/quote metadata in a SQLite transaction before
duplicate recovery routing. Real stored content is immutable on replay;
placeholder-only replays leave the row unchanged. Metadata-only replays can
recover structured mentions while awaiting text. Existing assistant ownership,
review and send gates still apply.

### Flow

```
WhatsApp
       │
       ▼
whatsapp-gateway (PM2, port 3006, Baileys session on local disk)
       │ webhook POST (messages.upsert)
       ▼
POST /api/support/ingest/evolution
       │ transforms payload → upserts conversation + message
       ▼
SQLite (conversations + messages)
       │
       ▼
Dashboard (SSE + API)
       │ operator sends reply
       ▼
POST /api/support/conversations/:id/messages or Contador outbox
       │ saves to DB + calls Evolution API sendText
       ▼
local Evolution-compatible API (:3006) → Baileys → WhatsApp
```

The route and client retain `evolution` names for compatibility with the
payload/endpoints already used by the dashboard. They do not identify the
underlying WhatsApp library.

### Environment Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `EVOLUTION_API_URL` | Local Baileys gateway compatibility URL | `http://localhost:3006` |
| `EVOLUTION_API_KEY` | Shared local gateway API key | secret |
| `EVOLUTION_WEBHOOK_SECRET` | Verifies gateway → copilot webhooks | secret |
| `EVOLUTION_INSTANCE_MAP` | Map instance→brand | `turbostation:turbo_station` |
| `BRAND_AGENT_MAP` | Optional explicit brand→agent overrides | `zev:support_zev` |
| `OPENCLAW_AGENT` | Optional shared fallback; unset means fail closed when no brand is resolved | `support_shared` |
| `GROUP_AGENT` / `OPENCLAW_GROUP_AGENT` | Optional group override; otherwise a resolved brand uses `support_<brand>` | `support_partner_groups` |
| `SUPPORT_COPILOT_MEDIA_DIR` | Shared inbound-media directory | repository `db/media` by default |
| `AGENT_EVENT_BASE_URL` | Dashboard base URL that receives agent events | `https://app.example.com` |
| `AGENT_EVENT_SECRET` | Dedicated shared secret for config/events | random secret |
| `PARTNER_AGENT_SECRET` | Secret of the app's `/api/agents/partner-memory` (partner assistant) | random secret |
| `HERMES_BIN` | Hermes CLI used by the partner assistant | `~/.local/bin/hermes` |
| `PARTNER_PROFILE_JOB_ENABLED` | Daily partner profile job (exactly `true` to run) | `false` |
| `PARTNER_PROFILE_MODEL` | OpenRouter model of the daily profile | `deepseek/deepseek-v4-flash` |
| `OPENROUTER_API_KEY` | Vision/classification provider | provider key |
| `AGENT_VISION_MODEL` | Cheap vision-capable model | `openai/gpt-4o-mini` |

Agent routing never assumes a Turbo Station tenant globally. A normal or group
conversation must resolve a brand-specific agent, an explicit map entry, or an
environment-configured fallback; otherwise the operation fails closed before
an OpenClaw workspace is selected.

### Gateway webhook setup

`ecosystem.config.js` configures `whatsapp-gateway` to send
`messages.upsert` events to:

```
POST https://logs.turbostation.com.br/api/support/ingest/evolution
```

Headers (if `EVOLUTION_WEBHOOK_SECRET` is set):
```
x-webhook-secret: <your-secret>
```

### WhatsApp Ingest (generic)

```bash
curl -X POST https://logs.turbostation.com.br/api/support/ingest/whatsapp \
  -H "Content-Type: application/json" \
  -d '{
    "brand_id": "turbo",
    "phone": "5521999991234",
    "customer_name": "João",
    "body": "Não consigo carregar",
    "external_message_id": "wa_abc123"
  }'
```

- Auto-creates conversation on first message from a phone number
- Deduplicates by `external_message_id`
- Normalizes phone (strips non-digits)

## Partner assistant (Hermes `parceiro`)

A partner who mentions the support number in their group gets an answer from the
Hermes profile `parceiro` (`hermes/profiles/parceiro`). The Agent Center decides
which groups are served (`partnerAssistant.allowedConversationIds`), which mention
JIDs trigger it and whether replies go out directly (`autoSend`, off by default).

- `lib/partner-assistant-runtime.js` claims the message (one durable
  `partner_assistant_jobs` row per message), builds a prompt with the last 15
  group messages (24h, phones/CPF/e-mails redacted) and runs
  `hermes -p parceiro chat -Q --query-file -` with the group's conversation id in
  `TURBO_PARCEIRO_CONVERSATION_ID`. The app resolves the partner from the group
  links; the model never chooses the scope.
- Shadow mode posts the answer to `POST /api/agents/partner-memory`
  (`propose_reply`): it becomes a review in Agentes e revisões and is sent only
  after approval. With `autoSend` the answer goes through the gateway and the
  interaction is recorded.
- A message the partner assistant owns is never handed to the station
  investigator, including provider replays. Failures retry up to 3 times through
  the agent-router worker sweep.
- **Unmentioned-message triage (shadow only):** the ingest uses the existing
  `GET /api/agents/config` response and the same partner-assistant policy
  (global/agent switches and conversation allowlist). `partnerAssistant.triageMode`
  missing, `off` or unknown skips the call. `shadow` schedules one background
  `POST /api/agents/partner-triage`, authenticated with `PARTNER_AGENT_SECRET`,
  with an 8-second timeout. Outbound messages, structured mentions, missing
  provider message ids and messages already owned by the mention assistant
  are excluded. Text is redacted and
  limited to 2,000 characters; no recent context is sent in this version.
  HTTP/network/JSON failures never propagate into ingest or trigger retries.
  A separate SQLite `partner_assistant_triage` reservation, committed before HTTP,
  dedupes message ids across replays/restarts without creating reply jobs/reviews.
  Reservations contain ids/time only and are retained to preserve dedupe;
  a crash after reservation may lose a shadow sample rather than pay again.
  Local success logs contain only ids, decision, intent and confidence.
  **`active` is also shadow in this release, even when the route returns `act:true`
  or `autoSend` is enabled:** this path never calls Hermes, replies or forwards.
  Existing downstream routing is unchanged. Actual active triage still needs a
  separate implementation with reply/forward gates, validation against human
  labels and an explicitly authorized release/activation. Rollback: set
  `triageMode=off` (the shared config cache lasts up to 60 seconds).
- **Daily profile** (`lib/partner-profile-job.js`, off unless
  `PARTNER_PROFILE_JOB_ENABLED=true`): once per Brasília day after 03:00, for
  every group with a partner link, reads only the messages since the last run,
  asks `PARTNER_PROFILE_MODEL` to update each linked partner's short profile from
  its current version (`read_profiles`, so team edits are kept) and writes it with
  `upsert_profile` (versioned and audited by the app). A failed group keeps its
  watermark and is retried the next day; output is validated and PII-redacted.
  Dashboard input contains only `askedBy`, a short numeric-redacted `question`
  and `at`; answers are ignored even if an older API still includes them, to
  preserve the group's capability boundary. Requires the Next question-only
  memory contract (turbo_station #2248) before activation.

### Simulating a partner message without WhatsApp

`lib/partner-whatsapp-simulator.js` boots the real service (`index.js`) on a
throwaway SQLite database with a stub central (serves the Agent Center config,
captures `propose_reply`/`record_interaction`, counts station-investigator calls)
and a stub Evolution gateway (counts sends, delivers nothing). For each scenario
`{ id, conversationId, question, context?, mention?, allowed?, autoSend?, groupJid?, sender? }`
it seeds the conversation and context, posts a simulated Evolution webhook (with a
structured mention unless `mention: false`) and returns
`{ claimed, answer, tools, reviewId, sentToGroup }`.

```bash
node scripts/simulate-partner-whatsapp.js --scenarios scenarios.json [--hermes <bin>] [--json]
```

- The child process gets an explicit environment: real Evolution credentials, the
  real central and every other secret in your shell are never forwarded, and the run
  aborts unless the gateway is the loopback stub. There is no option to change that.
- `--hermes` / `HERMES_BIN` selects the binary (a `*.js` path is a fake, run by Node).
  The real CLI needs the profile (`~/.hermes/profiles/parceiro/.env`) pointed at a
  **local** Next started with `PARTNER_AGENT_LOCAL_OVERRIDE=1` and conversation ids
  that exist in that local data; never production.
- One run has one `autoSend` mode (the Agent Center setting is global), and every
  scenario starts from a clean conversation (earlier scenarios' messages are removed).
- The same harness backs `__tests__/partner-assistant-webhook-integration.test.js`
  and `__tests__/partner-whatsapp-simulator.test.js` (fake Hermes).
- Prompt format: `hermes/profiles/parceiro/eval/run_eval.py` (`group` keys in
  `~/.hermes/eval/parceiro/groups.json`, cases with `context`) wraps questions like
  `buildPrompt`; both are tested against `eval/prompt_fixture.json`, so change the
  three together.

## PM2

```bash
pm2 start ecosystem.config.js --only whatsapp-gateway,support-copilot
pm2 save
pm2 logs whatsapp-gateway support-copilot
```

The gateway owns the WhatsApp socket, QR/auth state and media download. The
copilot owns webhook authentication, conversation/message persistence,
operator sends and agent routing. See [docs/CONTADOR.md](docs/CONTADOR.md) for
the accounting-agent boundaries and activation runbook.

### Memory budget

`max_memory_restart` is **256M**. Steady state measured on the live process is
86–102 MB RSS (heap 14–26 MB); the rest is headroom for transients — media
base64 and session-tail reads (the old `openclaw agent` stdout buffers are
gone with the retired agent path).

The previous 150M cap sat only ~50 MB above steady state and was being tripped
by a single transient, recycling the service and dropping in-flight work (160
restarts, bursts as tight as 11 min — issue #48). Raising the cap was the last
step, not the fix; see below.

### Agent session files

Each conversation has an append-only transcript at
`$OPENCLAW_HOME/agents/<agentId>/sessions/<sessionId>.jsonl`. These grow
without bound while a conversation stays active — the "Notificações Turbo
Station" alert feed reached 39 MB / 17k lines.

Two rules keep that from taking the service down again:

1. **Never read a session file whole.** Use `lib/session-file.js`
   (`countSessionLines`, `readSessionTail`, `rewriteSessionTailWithout`), all of
   which are bounded regardless of session size. `readFileSync(p,'utf8')
   .split('\n')` on that 39 MB file peaked at 208 MB RSS — past the old cap on
   its own. `__tests__/session-file.test.js` guards this with a peak-RSS
   assertion plus a CONTROL case running the old approach.
Session compaction (`openclaw sessions compact`) was retired together with
the OpenClaw agent; `compactSession` now only logs a skip. Existing transcript
files are left on disk untouched.

### Suggestion generation (off by default)

The OpenClaw agent harness (`openclaw agent` CLI and gateway) is retired so the
gateway can be switched off. `lib/copilot.js` never spawns `openclaw`:

- Suggestion generation runs only when `SUPPORT_COPILOT_SUGGESTIONS_ENABLED=true`.
  Any other value, including unset, is off (fail closed).
- Even when enabled, the `agent` backend is refused. Only the stateless
  backends (`SUGGESTION_BACKEND=claude-cli` or `openrouter`) generate text.
- Session injection, session compaction, learned-rule extraction and edit
  analysis ran through the agent and are now skipped.

Every skip writes one line to the pm2 log:
`[copilot-skip] action=<action> reason=<suggestions_disabled|agent_backend_retired|openclaw_agent_retired>`.
`POST /conversations/:id/suggest` answers `{ suggestion: null, skipped: <reason> }`
and stores no suggestion row. Message ingestion, storage, operator sends, the
gateway group handoff and the Contador flows do not go through this gate.
The copilot is expected to be rebuilt on Hermes later.

## Limited triage mode (off by default)

For 1:1 customer chats. Outside the team hours, a fixed template greets and asks
for what is missing (station, CPF, screenshot). No model is called. It sends at
most one message per conversation session and leaves human requests, anger,
legal questions and sales leads to the team. Code: `lib/triage.js`.

Set it with `PUT /api/support/settings/:brandId`:

| Field | Values |
| --- | --- |
| `triage_mode` | `off` (default), `shadow` (save a suggestion, send nothing), `send` |
| `triage_team_hours` | `{ "days": [1,2,3,4,5], "start": "HH:MM", "end": "HH:MM", "tz": "..." }`; required, triage runs outside it; `start` must be before `end` |

`send` still needs the auto-respond gate (`auto_respond` plus allowlist or
percent). Money cases are never sent by that gate. While `triage_mode` is not
`off`, the model's free-form reply is never auto-sent. Rollback: set `off`.
The PUT replaces the other settings it is not given, so send the full settings.

First evaluation: `shadow`, then compare the `triage:*` suggestions with what
the team sent the next morning.

## Database

SQLite with WAL mode. Core tables: `brands`, `conversations`, `messages`,
`suggestions`, `audit_log`; feature tables are added by idempotent startup
migrations, including the Contador outbox and daily-run ledger.

Schema and migrations run automatically on startup.

### Temporal evidence and status reply contract

The question clock (`payload.receivedAt`, Brasília) is explicit. Recent messages use the provider event timestamp (valid `provider_timestamp`, ingestion `created_at` only as fallback) for windowing, ordering and display. They are selected
inside `[receivedAt - 24h, receivedAt]` **before** the 15-message limit; a delayed job cannot
import later group messages as context. Python evaluation uses the same frozen-clock fixture.
The tool's `checkedAtBrasilia` is the current query time, not the question time. This does not
reconstruct historical Firestore connector/session snapshots or reinterpret current tools as
an as-of query. Calendar changes across delayed jobs still require separate period-aware evaluation.

For `station_status` and `station_usage`, the app emits `data.replyContract = { version: 1, tool: 'station_status' | 'station_usage', text }`.
The plugin writes that object separately to the trace, without the raw-result 8,000-character truncation.
The runtime ignores generated prose and uses the server text. Mixed status/usage questions compose both contracts deterministically; other consulted tools get an explicit unvalidated-part notice instead of silently dropping them. Status text states that requests for action need human review and no action was executed. Missing/malformed/oversized (3,000)
or conflicting contracts end the job as `failed`, without a send, proposal or another paid model attempt.
A missing/invalid trace also fails closed. Other tools still produce model prose when consulted alone: this contract does
not prove unrestricted answers about money, customers, knowledge or past days are correct.

Dependency: release the matching Next contract before adopting this monitor/profile change;
the old API will safely block status replies. Both PRs require separate release authorization.
Monitor merges can deploy automatically: **do not merge to test**. Profile installation, Agent Center
config, `autoSend` and allowlist activation are separate operations; this change performs none.
Regression tests use local stubs and synthetic data, never production WhatsApp or credentials.
