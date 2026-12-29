/**
 * Evolution API Webhook Adapter — Support Copilot
 *
 * POST /api/support/ingest/evolution — receives webhooks from Evolution API,
 * transforms the payload and feeds into the existing ingest logic.
 *
 * Supported events:
 *   - messages.upsert (incoming text, image, audio, video, document, sticker)
 *
 * Ignored:
 *   - fromMe = true (outbound echoes)
 *   - status events, group messages, etc.
 *
 * Example Evolution API webhook payload (messages.upsert):
 * {
 *   "event": "messages.upsert",
 *   "instance": "turbostation",
 *   "data": {
 *     "key": { "remoteJid": "5521999991234@s.whatsapp.net", "fromMe": false, "id": "3EB0XXX" },
 *     "pushName": "João Silva",
 *     "message": { "conversation": "Não consigo carregar" },
 *     "messageType": "conversation",
 *     "messageTimestamp": 1710862800
 *   }
 * }
 */

const { Router } = require('express');
const fs = require('fs');
const path = require('path');
const { db, stmts, nowIso, randomId, normalizePhone, mergeConversations } = require('../lib/db');
const { LOG_TAG, MEDIA_DIR, EVOLUTION_INSTANCE_BRAND_MAP, EVOLUTION_API_URL } = require('../lib/constants');
const { scheduleGroupSuggestion } = require('../lib/auto-suggest');
const { isOfxDocument } = require('../lib/contador');
const { evaluateAutoRespond, HUMAN_OWNED_STATUSES, AUTO_RESPOND_SETTING_COLUMNS } = require('../lib/auto-respond-gate');
const { TRIAGE_SETTING_COLUMNS, triageMode, triageApplies, buildTriageReply } = require('../lib/triage');
const { isConversationHumanOwned } = require('../lib/human-handoff');
const {
  enqueueContadorMessage,
  canRouteContadorEvent,
  hasQuotedContadorDraftReply,
  sendReply,
} = require('../lib/contador-runtime');
const { resolveCustomerData } = require('../lib/user-data');
const { emitEvent } = require('../lib/sse');
const { extractWhatsappMessageContext } = require('../lib/whatsapp-message-context');
const { prepareStationInvestigation, routeStationInvestigation } = require('../lib/station-investigator-runtime');
const { claimPartnerAssistantMessage, partnerAssistantOwns, runPartnerAssistantJob } = require('../lib/partner-assistant-runtime');
const { schedulePartnerTriage } = require('../lib/partner-assistant-triage');
const {
  handleFinancialApprovalReply,
  sendFinancialApprovalAcknowledgement,
  processFinancialApprovalWork,
} = require('../lib/financial-approval');

const router = Router();
// Ensure media directory exists
if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });

/**
 * Async helper: fetch group subject (name) from WhatsApp gateway and update the conversation.
 * Runs in the background — does NOT block the webhook response.
 */
function fetchGroupName(instance, groupJid, conversationId) {
  const url = `${EVOLUTION_API_URL}/group/${encodeURIComponent(instance)}/${encodeURIComponent(groupJid)}/metadata`;
  fetch(url)
    .then(r => r.ok ? r.json() : null)
    .then(data => {
      if (data?.subject) {
        db.prepare('UPDATE conversations SET customer_name = ?, updated_at = ? WHERE id = ?')
          .run(data.subject, nowIso(), conversationId);
        console.log(`${LOG_TAG} Updated group name for ${conversationId}: "${data.subject}"`);
      }
    })
    .catch(err => {
      console.warn(`${LOG_TAG} Could not fetch group metadata for ${groupJid}:`, err.message);
    });
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Extract phone number from remoteJid.
 * Formats: "5521999991234@s.whatsapp.net" or "5521999991234@lid"
 */
function phoneFromJid(remoteJid) {
  if (!remoteJid) return null;
  return remoteJid.split('@')[0];
}

/**
 * Check if the message is from a group (not individual chat).
 * Group JIDs end with @g.us
 */
function isGroupMessage(remoteJid) {
  return remoteJid && remoteJid.endsWith('@g.us');
}

/**
 * Extract text body from Evolution API message object.
 * Handles multiple message types:
 *  - conversation (plain text)
 *  - extendedTextMessage (text with link preview, etc.)
 *  - imageMessage (caption)
 *  - videoMessage (caption)
 *  - audioMessage (transcription note)
 *  - documentMessage (caption or filename)
 *  - stickerMessage
 */
function extractBody(message, messageType) {
  if (!message) return null;

  // Plain text
  if (message.conversation) return message.conversation;

  // Extended text (link previews, quotes, etc.)
  if (message.extendedTextMessage?.text) return message.extendedTextMessage.text;

  // Image with caption
  if (message.imageMessage?.caption) return message.imageMessage.caption;
  if (message.imageMessage) return '[📷 Imagem]';

  // Video with caption
  if (message.videoMessage?.caption) return message.videoMessage.caption;
  if (message.videoMessage) return '[🎥 Vídeo]';

  // Audio
  if (message.audioMessage) return '[🎤 Áudio]';

  // Document
  if (message.documentMessage?.fileName) return `[📎 ${message.documentMessage.fileName}]`;
  if (message.documentMessage) return '[📎 Documento]';

  // Sticker
  if (message.stickerMessage) return '[🎨 Sticker]';

  // Location
  if (message.locationMessage) {
    const lat = message.locationMessage.degreesLatitude;
    const lng = message.locationMessage.degreesLongitude;
    return `[📍 Localização: ${lat}, ${lng}]`;
  }

  // Contact card
  if (message.contactMessage) return `[👤 Contato: ${message.contactMessage.displayName || 'N/A'}]`;

  // Template message (from business accounts like banks, stores, etc.)
  if (message.templateMessage) {
    const tmpl = message.templateMessage;
    // hydratedTemplate has the actual rendered content
    const hydrated = tmpl.hydratedTemplate || tmpl.hydratedFourRowTemplate || {};
    const parts = [];
    if (hydrated.hydratedTitleText) parts.push(hydrated.hydratedTitleText);
    if (hydrated.hydratedContentText) parts.push(hydrated.hydratedContentText);
    if (parts.length > 0) return parts.join('\n');
    // Fallback: try other template fields
    if (tmpl.contentText) return tmpl.contentText;
    return '[📋 Mensagem de template]';
  }

  // List message (interactive list selection)
  if (message.listMessage) {
    return message.listMessage.description || message.listMessage.title || '[📋 Lista]';
  }

  // Button response
  if (message.buttonsResponseMessage) {
    return message.buttonsResponseMessage.selectedDisplayText || '[🔘 Botão selecionado]';
  }

  // Interactive message (buttons, lists, products)
  if (message.interactiveMessage) {
    const body = message.interactiveMessage.body?.text;
    const header = message.interactiveMessage.header?.title;
    if (body) return header ? `${header}\n${body}` : body;
    if (header) return header;
    return '[📋 Mensagem interativa]';
  }

  // Fallback
  return `[${messageType || 'unknown'}]`;
}

// Only the bare extractBody fallback, never the descriptive media markers or
// a body containing prose. WhatsApp types are conversation or *Message.
function isBodyFallback(body) {
  return typeof body === 'string' && /^\[(?:unknown|conversation|[A-Za-z][A-Za-z0-9]*Message)\]$/.test(body);
}

function repairPlaceholderDuplicate(messageId, body, groupBody, whatsappContext) {
  const hasBody = body.trim().length > 0 && !isBodyFallback(body);
  if (!hasBody && whatsappContext.mentionedJids.length === 0) return;

  // Re-read and repair under the same SQLite write transaction: concurrent
  // deliveries cannot replace text that another delivery already recovered.
  db.transaction(() => {
    const stored = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!stored || stored.direction !== 'inbound' || stored.source !== 'evolution') return;
    const rawBody = stored.raw_body;
    if (!isBodyFallback(rawBody) || stored.body !== `[${stored.sender_name}]: ${rawBody}`) return;
    const mentionedJids = [...new Set([
      ...JSON.parse(stored.mentioned_jids_json || '[]'), ...whatsappContext.mentionedJids,
    ])];
    db.prepare(`UPDATE messages SET body = ?, raw_body = ?, mentioned_jids_json = ?,
      quoted_message_id = COALESCE(?, quoted_message_id),
      quoted_sender_id = COALESCE(?, quoted_sender_id),
      provider_timestamp = COALESCE(?, provider_timestamp),
      is_forwarded = MAX(is_forwarded, ?), forwarding_score = MAX(forwarding_score, ?)
      WHERE id = ?`)
      .run(hasBody ? groupBody : stored.body, hasBody ? body : rawBody, JSON.stringify(mentionedJids),
        whatsappContext.quotedMessageId, whatsappContext.quotedSenderId, whatsappContext.providerTimestamp,
        whatsappContext.isForwarded ? 1 : 0, whatsappContext.forwardingScore, messageId);
  }).immediate();
}

/**
 * Extract media metadata if present.
 */
function extractMedia(message) {
  const mediaTypes = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'];

  for (const type of mediaTypes) {
    if (message[type]) {
      return {
        media_type: type.replace('Message', ''),
        mimetype: message[type].mimetype || null,
        url: message[type].url || null,
        filename: message[type].fileName || null,
        caption: message[type].caption || null,
      };
    }
  }
  return null;
}

function quotedMessageId(message) {
  const candidates = [
    message?.extendedTextMessage?.contextInfo,
    message?.imageMessage?.contextInfo,
    message?.documentMessage?.contextInfo,
    message?.videoMessage?.contextInfo,
  ];
  return candidates.find(Boolean)?.stanzaId || null;
}

function quotedOutboundMessage(message, conversationId) {
  const stanzaId = quotedMessageId(message);
  if (!stanzaId) return null;
  const row = db.prepare(`
    SELECT body, source, media_json FROM messages
    WHERE conversation_id = ? AND external_message_id = ?
      AND direction = 'outbound' AND source IN ('contador', 'system')
    LIMIT 1
  `).get(conversationId, stanzaId) || null;
  if (!row) return null;
  let draftId = null;
  try {
    const metadata = row.media_json ? JSON.parse(row.media_json) : null;
    if (metadata?.contador?.kind === 'draft_prompt' && typeof metadata.contador.draftId === 'string') {
      draftId = metadata.contador.draftId;
    }
  } catch (_) {
    // Legacy or malformed metadata is never trusted to authorize a write.
  }
  return { ...row, draftId };
}

function durableReplayOwner(localMessageId, externalMessageId) {
  return db.prepare(`
    SELECT 'station' owner FROM station_investigation_jobs
      WHERE message_id = ? AND status <> 'claimed'
    UNION ALL
    SELECT 'media' owner FROM agent_media_jobs WHERE message_id = ?
    UNION ALL
    SELECT 'contador' owner FROM contador_jobs WHERE message_id = ?
    LIMIT 1
  `).get(externalMessageId, localMessageId, externalMessageId) || null;
}

function recentConversationContext(conversationId) {
  try {
    const recentMsgs = db.prepare(
      'SELECT direction, body FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 5'
    ).all(conversationId);
    return recentMsgs.reverse().map(m => {
      const role = m.direction === 'inbound' ? 'Cliente' : 'Operador';
      return `[${role}]: ${m.body}`;
    }).join('\n');
  } catch { return ''; }
}

// ─── Main webhook handler ───────────────────────────────────────────────────

router.post('/', async (req, res) => {
  const { event, instance, data } = req.body;

  // Only process messages.upsert events
  if (event !== 'messages.upsert') {
    return res.json({ ok: true, skipped: true, reason: `event ${event} not handled` });
  }

  if (!data || !data.key) {
    return res.status(400).json({ error: 'Invalid payload: missing data.key' });
  }

  const { key, pushName, message, messageType, messageTimestamp } = data;

  // Determine message direction: fromMe = outbound (operator replied from WhatsApp)
  const direction = key.fromMe ? 'outbound' : 'inbound';

  // Skip protocol/system messages (read receipts, key distribution, reactions, etc.)
  const skipTypes = ['protocolMessage', 'senderKeyDistributionMessage', 'reactionMessage', 'messageContextInfo'];
  if (messageType && skipTypes.includes(messageType)) {
    return res.json({ ok: true, skipped: true, reason: `messageType ${messageType} filtered` });
  }
  if (message && message.protocolMessage) {
    return res.json({ ok: true, skipped: true, reason: 'protocolMessage detected' });
  }

  // Detect group messages — store with separate channel
  const isGroup = isGroupMessage(key.remoteJid);
  const channel = isGroup ? 'whatsapp-group' : 'whatsapp';

  // Extract phone from JID (for 1:1) or group JID (for groups)
  const phone = phoneFromJid(key.remoteJid);
  if (!phone) {
    return res.status(400).json({ error: 'Could not extract phone from remoteJid' });
  }

  // Map Evolution API instance name → brand_id
  const brandId = EVOLUTION_INSTANCE_BRAND_MAP[instance] || instance;

  // Extract text body
  const body = extractBody(message, messageType);
  if (!body) {
    return res.json({ ok: true, skipped: true, reason: 'no extractable body' });
  }
  const whatsappContext = extractWhatsappMessageContext(message, messageTimestamp);

  // Extract media info (if any)
  const media = extractMedia(message || {});

  // Save media file if base64 data was included by gateway
  const { mediaBase64, mediaMimetype } = data;
  if (media && mediaBase64) {
    try {
      const extMap = { 'audio/ogg': 'ogg', 'audio/ogg; codecs=opus': 'ogg', 'audio/mpeg': 'mp3', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'application/pdf': 'pdf' };
      const ext = extMap[(mediaMimetype || '').toLowerCase()] || 'bin';
      const filename = `${key.id}.${ext}`;
      const filepath = path.join(MEDIA_DIR, filename);
      fs.writeFileSync(filepath, Buffer.from(mediaBase64, 'base64'));
      media.url = `/api/support/media/${filename}`;
      media.mimetype = mediaMimetype || media.mimetype;
      console.log(`${LOG_TAG} Saved media: ${filename} (${Buffer.from(mediaBase64, 'base64').length} bytes)`);
    } catch (err) {
      console.error(`${LOG_TAG} Failed to save media:`, err.message);
    }
  }

  const normalizedPhone = normalizePhone(phone);
  const externalMessageId = key.id;

  // ─── Group conversations ──────────────────────────────────────────────
  if (isGroup) {
    // For groups: use the group JID as the conversation key
    // The sender is tracked via pushName in the message body prefix
    const groupJid = key.remoteJid;
    const senderName = pushName || (key.participant ? phoneFromJid(key.participant) : null) || 'Unknown';
    const senderId = key.participant ? normalizePhone(phoneFromJid(key.participant)) : null;

    // Find or create group conversation by group JID
    let existing = db.prepare(
      `SELECT * FROM conversations WHERE brand_id = ? AND channel = 'whatsapp-group' AND customer_phone = ?`
    ).get(brandId, groupJid);

    const now = nowIso();
    let conversationId;
    let created = false;

    if (existing) {
      conversationId = existing.id;

      // Reopen a closed group on new inbound (mirrors 1:1) so it resurfaces
      // and the copilot can suggest a reply. Groups get auto-closed after
      // inactivity, so without this the suggestion path would always skip them.
      if (existing.status === 'closed' && direction === 'inbound') {
        db.prepare(`UPDATE conversations SET status = 'open', updated_at = ? WHERE id = ?`)
          .run(now, existing.id);
        try {
          db.prepare(`UPDATE session_context SET compacted_at = NULL, full_context_sent = 0, last_msg_index = 0 WHERE conversation_id = ?`)
            .run(existing.id);
        } catch (_) { /* session_context may not exist yet */ }
        db.prepare(`INSERT INTO audit_log (id, brand_id, conversation_id, action, actor_user_id, metadata_json, created_at) VALUES (?,?,?,?,?,?,?)`)
          .run(randomId('audit'), brandId, existing.id, 'support.reopen', null, JSON.stringify({ reason: 'new_inbound_message', channel: 'whatsapp-group' }), now);
        emitEvent({ type: 'conversation_update', conversationId: existing.id, brandId });
      } else {
        db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
          .run(now, existing.id);
      }

      // Backfill group name if still using fallback JID-based name
      if (existing.customer_name && existing.customer_name.startsWith('Grupo 1')) {
        fetchGroupName(instance, groupJid, existing.id);
      }
    } else {
      conversationId = randomId('conv');
      created = true;
      // Use the group JID as customer_phone (stable group identifier)
      db.prepare(`
        INSERT INTO conversations (id, brand_id, channel, external_user_id, external_conversation_id,
          customer_phone, customer_name, status, assigned_agent_id, priority,
          last_message_at, last_inbound_at, last_outbound_at, unread_count, created_at, updated_at)
        VALUES (?, ?, 'whatsapp-group', NULL, ?, ?, ?, 'open', NULL, 'normal', NULL, NULL, NULL, 0, ?, ?)
      `).run(conversationId, brandId, groupJid, groupJid, `Grupo ${groupJid.split('@')[0]}`, now, now);
      console.log(`${LOG_TAG} Created group conv ${conversationId} for ${groupJid}`);
      // Async: fetch real group name from gateway
      fetchGroupName(instance, groupJid, conversationId);
    }

    const groupBody = direction === 'inbound' ? `[${senderName}]: ${body}` : body;

    // Dedup by external_message_id. If a crash happened after the inbound
    // message commit but before durable media routing, the provider replay is
    // also the recovery path for the missing media/Contador job.
    if (externalMessageId) {
      const dup = stmts.findMsgByExternalId.get(conversationId, brandId, externalMessageId);
      if (dup) {
        if (direction === 'inbound') {
          repairPlaceholderDuplicate(dup.id, body, groupBody, whatsappContext);
          if (durableReplayOwner(dup.id, externalMessageId)) {
            return res.json({ id: dup.id, conversationId, duplicate: true });
          }
          const stationInput = {
            messageId: externalMessageId, conversationId, brandId, groupJid,
            instance, senderId, receivedAt: whatsappContext.providerTimestamp || now, whatsappContext,
          };
          const quoted = quotedOutboundMessage(message, conversationId);
          const contadorEvent = {
            messageId: externalMessageId,
            conversationId,
            brandId,
            groupJid,
            instance,
            direction,
            sender: senderName,
            senderId,
            body,
            media,
            replyToContador: quoted?.source === 'contador',
            quotedContadorDraftId: quoted?.draftId || null,
          };
          try {
            await (async () => {
              const { loadConfig, accountingGroupFromConfig } = require('../lib/agent-router');
              const quotedContadorReply = hasQuotedContadorDraftReply(contadorEvent);
              let sharedAgentConfig = null;
              let sharedAgentConfigError = null;
              try {
                sharedAgentConfig = await loadConfig(brandId, quotedContadorReply ? { fresh: true } : undefined);
              } catch (error) {
                sharedAgentConfigError = error;
              }
              if (quotedContadorReply && sharedAgentConfigError) throw sharedAgentConfigError;
              if (quotedContadorReply && !sharedAgentConfig) {
                throw new Error('fresh_agent_config_required');
              }
              contadorEvent.accountingGroup = accountingGroupFromConfig(sharedAgentConfig, conversationId);
              if (quotedContadorReply) {
                enqueueContadorMessage(contadorEvent);
                return;
              }
              // Bank statements never enter the paid media classifier. The
              // Contador's own group/sender/API-key gates decide whether to queue.
              if (isOfxDocument(media)) {
                enqueueContadorMessage(contadorEvent);
                return;
              }
              // A replay of a message the partner assistant owns is already
              // handled (its worker retries); never hand it to the investigator.
              if (partnerAssistantOwns(stationInput.messageId)) return;
              const prepared = await prepareStationInvestigation(stationInput, {
                loadConfig: async () => {
                  if (sharedAgentConfigError) throw sharedAgentConfigError;
                  return sharedAgentConfig;
                },
              });
              if (!prepared?.claimed
                  && prepared?.result?.reason === 'config_unavailable'
                  && !media
                  && whatsappContext.mentionedJids.length > 0) {
                throw new Error('station_config_unavailable');
              }
              if (prepared?.claimed) {
                void routeStationInvestigation(stationInput, { prepared })
                  .catch(err => console.warn(`${LOG_TAG} duplicate station recovery failed for ${dup.id}:`, err.message));
                return;
              }
              if (media && ['image', 'document'].includes(media.media_type)) {
                const { routeInboundMessageDurably } = require('../lib/agent-router');
                const recoveryInput = {
                  messageId: dup.id, externalMessageId, conversationId, brandId, groupJid,
                  instance, sender: senderName, senderId, body: groupBody, media, receivedAt: now,
                  replyToContador: contadorEvent.replyToContador,
                  quotedContadorDraftId: contadorEvent.quotedContadorDraftId,
                  deferEnergyInvoiceEvent: canRouteContadorEvent(contadorEvent),
                };
                await routeInboundMessageDurably(recoveryInput, { enqueueOnly: true });
                void routeInboundMessageDurably(recoveryInput)
                  .catch(err => console.warn(`${LOG_TAG} duplicate media recovery failed for ${dup.id}:`, err.message));
              }
            })();
          } catch (err) {
            console.warn(`${LOG_TAG} duplicate recovery failed for ${dup.id}:`, err.message);
            return res.status(503).json({ error: 'duplicate_recovery_failed' });
          }
        }
        return res.json({ id: dup.id, conversationId, duplicate: true });
      }
    }

    // Insert message — prefix body with sender name for group context
    const msgId = randomId('msg');
    const mediaJson = media ? JSON.stringify(media) : null;

    db.transaction(() => {
      db.prepare(`
        INSERT INTO messages (id, conversation_id, brand_id, direction, source, body, raw_body, author_id, external_message_id, media_json, delivery_status, sender_id, sender_name,
          provider_timestamp, quoted_message_id, quoted_sender_id, mentioned_jids_json, is_forwarded, forwarding_score, created_at)
        VALUES (?, ?, ?, ?, 'evolution', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(msgId, conversationId, brandId, direction, groupBody, body, null, externalMessageId || null, mediaJson,
        direction === 'outbound' ? 'sent' : null, senderId, senderName, whatsappContext.providerTimestamp,
        whatsappContext.quotedMessageId, whatsappContext.quotedSenderId, JSON.stringify(whatsappContext.mentionedJids),
        whatsappContext.isForwarded ? 1 : 0, whatsappContext.forwardingScore, now);

      if (direction === 'inbound') {
        db.prepare('UPDATE conversations SET last_message_at = ?, last_inbound_at = ?, unread_count = unread_count + 1, updated_at = ? WHERE id = ?')
          .run(now, now, now, conversationId);
      } else {
        db.prepare('UPDATE conversations SET last_message_at = ?, last_outbound_at = ?, updated_at = ? WHERE id = ?')
          .run(now, now, now, conversationId);
      }
    })();

    console.log(`${LOG_TAG} Group ingest: ${created ? 'new' : 'existing'} conv ${conversationId}, msg ${msgId}, group ${groupJid}, sender ${senderName}`);

    // Track group participants (phone + name) for partner resolution / linking.
    if (direction === 'inbound' && key.participant) {
      try {
        const participantPhone = normalizePhone(phoneFromJid(key.participant));
        if (participantPhone) {
          db.prepare(`
            INSERT INTO group_participants (group_jid, phone, name, msg_count, first_seen_at, last_seen_at)
            VALUES (?, ?, ?, 1, ?, ?)
            ON CONFLICT(group_jid, phone) DO UPDATE SET
              name = COALESCE(excluded.name, group_participants.name),
              msg_count = group_participants.msg_count + 1,
              last_seen_at = excluded.last_seen_at
          `).run(groupJid, participantPhone, senderName || null, now, now);
        }
      } catch (e) {
        console.warn(`${LOG_TAG} participant upsert failed:`, e.message);
      }
    }

    // Push SSE event
    const updatedConv = stmts.getConversation.get(conversationId);
    emitEvent({
      type: created ? 'conversation_created' : 'message',
      conversationId,
      direction,
      brandId,
      channel: 'whatsapp-group',
      message: {
        id: msgId,
        conversation_id: conversationId,
        brand_id: brandId,
        direction,
        source: 'evolution',
        body: groupBody,
        author_id: null,
        media_json: mediaJson,
        delivery_status: direction === 'outbound' ? 'sent' : null,
        created_at: now,
      },
      conversation: updatedConv ? {
        id: updatedConv.id,
        status: updatedConv.status,
        customerName: updatedConv.customer_name,
        customerPhone: updatedConv.customer_phone,
        lastMessageAt: updatedConv.last_message_at,
        unreadCount: updatedConv.unread_count,
        lastMessagePreview: groupBody,
        profilePicUrl: updatedConv.profile_pic_url,
        tags: updatedConv.tags_json ? JSON.parse(updatedConv.tags_json) : [],
      } : null,
    });

    // Media/station requests first enter the reviewed central router. If that
    // router is explicitly disabled or ineligible, fall back to the pre-existing
    // Contador/group-suggestion behavior. A successful central classification
    // owns the message, so a PDF is never parsed twice during rollout.
    if (direction === 'inbound') {
      const stationInput = {
        messageId: externalMessageId || msgId, conversationId, brandId, groupJid, instance,
        senderId, receivedAt: whatsappContext.providerTimestamp || now, whatsappContext,
      };
      const quoted = quotedOutboundMessage(message, conversationId);
      // Which agent serves this group is decided in the Agent Center, not here.
      // undefined means the central was unreachable, and classifyInbound then
      // falls back to CONTADOR_GROUP_CONVERSATION_ID.
      const contadorEvent = {
        messageId: externalMessageId || msgId,
        conversationId,
        brandId,
        groupJid,
        instance,
        direction,
        sender: senderName,
        senderId,
        body,
        media,
        replyToContador: quoted?.source === 'contador',
        quotedContadorDraftId: quoted?.draftId || null,
      };
      if (quoted?.body && /\bEXP-[A-F0-9]{8}\b/i.test(quoted.body)) {
        const { routeExpenseDecisionReply } = require('../lib/agent-router');
        const decision = await routeExpenseDecisionReply({
          messageId: msgId, externalMessageId, conversationId, brandId, senderId,
          body, quotedBody: quoted.body,
        });
        if (decision.handled) {
          // decision.silent = not an accounting conversation; the agent must
          // not speak there at all, not even to refuse.
          if (!decision.silent && decision.reply) await sendReply(decision.reply, contadorEvent).catch((err) => console.warn(`${LOG_TAG} expense decision reply failed:`, err.message));
          return res.status(201).json({ id: msgId, conversationId, created, duplicate: false, source: 'evolution', channel: 'whatsapp-group', expenseDecision: true });
        }
      }
      const { loadConfig, accountingGroupFromConfig } = require('../lib/agent-router');
      const quotedContadorReply = hasQuotedContadorDraftReply(contadorEvent);
      let sharedAgentConfig = null;
      let sharedAgentConfigError = null;
      try {
        sharedAgentConfig = await loadConfig(brandId, quotedContadorReply ? { fresh: true } : undefined);
      } catch (error) {
        sharedAgentConfigError = error;
      }
      if (quotedContadorReply && sharedAgentConfigError) {
        return res.status(503).json({ error: 'fresh_agent_config_required' });
      }
      if (quotedContadorReply && !sharedAgentConfig) {
        return res.status(503).json({ error: 'fresh_agent_config_required' });
      }
      contadorEvent.accountingGroup = accountingGroupFromConfig(sharedAgentConfig, conversationId);
      if (sharedAgentConfig && !sharedAgentConfigError) {
        // Observation only, independent of downstream routing; never await triage.
        schedulePartnerTriage({
          messageId: externalMessageId, conversationId, brandId, direction, body, whatsappContext,
        }, sharedAgentConfig);
      }
      if (quotedContadorReply) {
        // Resolve authenticated Contador continuations before the stateful
        // station preflight so they cannot reserve station quota or ownership.
        const contadorRoute = enqueueContadorMessage(contadorEvent);
        if (contadorRoute.kind === 'ignored') {
          scheduleGroupSuggestion(conversationId, brandId, { media: !!media });
        }
        return res.status(201).json({
          id: msgId, conversationId, created, duplicate: false,
          source: 'evolution', channel: 'whatsapp-group',
        });
      }
      // OFX is a financial document, not an image/PDF to classify with a model.
      // Even when intake is disabled or the sender is untrusted, do not forward
      // its contents into the generic media pipeline.
      if (isOfxDocument(media)) {
        const contadorRoute = enqueueContadorMessage(contadorEvent);
        return res.status(201).json({
          id: msgId, conversationId, created, duplicate: false,
          source: 'evolution', channel: 'whatsapp-group',
          bankStatementQueued: contadorRoute.kind === 'ofx' && contadorRoute.enqueued === true,
        });
      }
      // Partner assistant (Hermes `parceiro`): a mention of the support number in
      // a group the Agent Center assigned to it. It takes precedence over the
      // station investigator so one message never gets two answers.
      if (sharedAgentConfig && !sharedAgentConfigError) {
        let partnerClaim = { owned: false };
        try {
          partnerClaim = claimPartnerAssistantMessage({
            messageId: externalMessageId || msgId, conversationId, brandId, groupJid, instance, direction,
            body: groupBody, receivedAt: whatsappContext.providerTimestamp || now, whatsappContext,
          }, sharedAgentConfig);
        } catch (err) {
          console.warn(`${LOG_TAG} partner assistant claim failed for ${msgId}:`, err.message);
        }
        if (partnerClaim.owned) {
          if (partnerClaim.fresh) {
            void runPartnerAssistantJob(externalMessageId || msgId)
              .catch(err => console.warn(`${LOG_TAG} partner assistant failed for ${msgId}:`, err.message));
          }
          return res.status(201).json({
            id: msgId, conversationId, created, duplicate: false,
            source: 'evolution', channel: 'whatsapp-group', partnerAssistant: true,
          });
        }
      }
      const stationPreparation = await prepareStationInvestigation(stationInput, {
        loadConfig: async () => {
          if (sharedAgentConfigError) throw sharedAgentConfigError;
          return sharedAgentConfig;
        },
      }).catch((err) => {
        console.warn(`${LOG_TAG} station investigator preflight failed for ${msgId}:`, err.message);
        return { claimed: false, ready: false, result: { skipped: true, reason: 'preflight_failed' } };
      });
      if (!stationPreparation.claimed
          && stationPreparation.result?.reason === 'config_unavailable'
          && !media
          && whatsappContext.mentionedJids.length > 0) {
        return res.status(503).json({ error: 'station_config_unavailable' });
      }
      // Central media router: every image/PDF is classified once. Text-only
      // messages use a free deterministic gate and invoke the model only when
      // they look like a request to inspect a charger.
      const stationRequest = /\b(carregador|esta[cç][aã]o|offline|falha|erro|analis|verific|ocpp)\b/i.test(body);
      if (stationPreparation.claimed) {
        void routeStationInvestigation(stationInput, { prepared: stationPreparation })
          .catch(err => console.warn(`${LOG_TAG} station investigator failed for ${msgId}:`, err.message));
        return res.status(201).json({
          id: msgId, conversationId, created, duplicate: false,
          source: 'evolution', channel: 'whatsapp-group', stationInvestigation: true,
        });
      } else if ((media && ['image', 'document'].includes(media.media_type)) || stationRequest) {
        const { routeInboundMessageDurably } = require('../lib/agent-router');
        routeInboundMessageDurably({
          messageId: msgId, externalMessageId, conversationId, brandId, groupJid,
          instance, sender: senderName, senderId, body: groupBody, media, receivedAt: now,
          replyToContador: contadorEvent.replyToContador,
          quotedContadorDraftId: contadorEvent.quotedContadorDraftId,
          deferEnergyInvoiceEvent: canRouteContadorEvent(contadorEvent),
        }).then(result => {
          if ((result?.skipped || result?.status === 'error') && !result?.fallbackHandled) {
            const contadorRoute = enqueueContadorMessage(contadorEvent);
            if (contadorRoute.kind === 'ignored') {
              scheduleGroupSuggestion(conversationId, brandId, { media: !!media });
            }
          } else if (result?.kind === 'energy_invoice' && result.eventDeferred) {
            // The router committed the Contador job in the same SQLite
            // transaction as the classification. Nothing remains to enqueue in
            // this post-response callback.
          }
        }).catch(err => {
          console.warn(`${LOG_TAG} agent router failed for ${msgId}:`, err.message);
          // The durable media job owns transient configuration/classification
          // failures and will retry. Do not reserve the Contador message id with
          // an extraction-less fallback while that retry is pending.
        });
      } else {
        const contadorRoute = enqueueContadorMessage(contadorEvent);
        if (contadorRoute.kind === 'ignored') {
          scheduleGroupSuggestion(conversationId, brandId, { media: false });
        }
      }
    }

    return res.status(201).json({
      id: msgId,
      conversationId,
      created,
      duplicate: false,
      source: 'evolution',
      channel: 'whatsapp-group',
    });
  }

  // ─── 1:1 conversations (existing logic below) ─────────────────────────

  // Detect LID format (WhatsApp internal ID, not a real phone number — typically > 13 digits)
  const isLid = normalizedPhone.length > 13;

  // ─── Upsert conversation ───────────────────────────────────────────────
  // Unified lookup: check both customer_phone AND phone_aliases in one query.
  // This fixes the LID ↔ phone dedup gap where a LID-created conv (phone=null)
  // would not be found when outbound messages arrive with the real phone number.
  let existing = stmts.findConvByPhoneOrAlias.get(normalizedPhone, normalizedPhone);

  // If not found normally, check if this is the real phone replying to a validation challenge
  if (!existing && !isLid) {
    try {
      existing = db.prepare(`SELECT * FROM conversations WHERE pending_validation_phone = ? AND status != 'closed' LIMIT 1`).get(normalizedPhone);
    } catch (e) { /* ignore if column missing */ }
  }

  // Self-heal brand_id: if instance mapping changed, update conv to correct brand
  if (existing && existing.brand_id !== brandId) {
    db.prepare('UPDATE conversations SET brand_id = ?, updated_at = ? WHERE id = ?')
      .run(brandId, nowIso(), existing.id);
    console.log(`${LOG_TAG} Self-healed brand_id on conv ${existing.id}: ${existing.brand_id} → ${brandId}`);
    existing.brand_id = brandId;
  }

  const now = nowIso();
  let conversationId;
  let created = false;

  // Only update customer_name from inbound messages (pushName from fromMe = our own name)
  const customerName = direction === 'inbound' ? (pushName || null) : null;

  if (existing) {
    conversationId = existing.id;

    // Reopen closed conversations on new inbound message (new atendimento)
    if (existing.status === 'closed' && direction === 'inbound') {
      db.prepare(`UPDATE conversations SET status = 'open', updated_at = ? WHERE id = ?`)
        .run(now, existing.id);
      console.log(`${LOG_TAG} Reopened closed conv ${existing.id} — new atendimento`);

      // Reset compact flag so this new atendimento can be compacted when it closes
      try {
        db.prepare(`UPDATE session_context SET compacted_at = NULL, full_context_sent = 0, last_msg_index = 0 WHERE conversation_id = ?`)
          .run(existing.id);
      } catch (_) { /* session_context may not exist yet */ }

      // Audit log
      db.prepare(`INSERT INTO audit_log (id, brand_id, conversation_id, action, actor_user_id, metadata_json, created_at) VALUES (?,?,?,?,?,?,?)`)
        .run(randomId('audit'), brandId, existing.id, 'support.reopen', null, JSON.stringify({ reason: 'new_inbound_message' }), now);

      emitEvent({ type: 'conversation_update', conversationId: existing.id, brandId });
    }

    // Backfill: if conv was created from LID (no customer_phone) and we now
    // have the real phone from an outbound or inbound message, set it.
    if (!existing.customer_phone && !isLid) {
      db.prepare(`
        UPDATE conversations SET customer_phone = ?, updated_at = ? WHERE id = ?
      `).run(normalizedPhone, now, existing.id);
      console.log(`${LOG_TAG} Backfilled customer_phone=${normalizedPhone} on conv ${existing.id}`);

      // Auto-merge: check if ANOTHER conversation already has this real phone number.
      // This happens when: Conv A (real phone) exists, then customer messages via LID (Conv B created).
      // When we backfill Conv B's phone, we detect Conv A as duplicate and merge them.
      const duplicate = stmts.findDuplicateConv.get(existing.id, normalizedPhone, normalizedPhone);
      if (duplicate) {
        // Keep the conversation with more messages (or the older one if equal)
        const existingMsgCount = stmts.countMessages.get(existing.id)?.total || 0;
        const dupMsgCount = stmts.countMessages.get(duplicate.id)?.total || 0;
        const keepId = dupMsgCount > existingMsgCount ? duplicate.id : existing.id;
        const mergeId = keepId === existing.id ? duplicate.id : existing.id;
        const result = mergeConversations(keepId, mergeId);
        if (result.merged) {
          console.log(`${LOG_TAG} Auto-merged conv ${mergeId} into ${keepId} (phone=${normalizedPhone})`);
          conversationId = keepId;
          emitEvent({ type: 'conversation_merged', targetId: keepId, sourceId: mergeId, brandId });
        }
      }
    }

    if (isLid && existing.customer_phone) {
      const aliases = existing.phone_aliases || '';
      if (!aliases.split(',').includes(normalizedPhone)) {
        const newAliases = aliases ? `${aliases},${normalizedPhone}` : normalizedPhone;
        db.prepare(`
          UPDATE conversations SET phone_aliases = ?, updated_at = ? WHERE id = ?
        `).run(newAliases, now, existing.id);
        console.log(`${LOG_TAG} Added LID ${normalizedPhone} as alias on conv ${existing.id}`);
      }

      // Auto-merge: check if there's an orphaned LID-only conv that should be merged.
      // This happens when: Conv B (LID only, no phone) exists, then customer contacts via real phone (Conv A).
      // When a new LID message arrives for Conv A, check if Conv B still exists separately.
      const lidDuplicate = stmts.findDuplicateConv.get(existing.id, normalizedPhone, normalizedPhone);
      if (lidDuplicate) {
        const result = mergeConversations(existing.id, lidDuplicate.id);
        if (result.merged) {
          console.log(`${LOG_TAG} Auto-merged LID-only conv ${lidDuplicate.id} into ${existing.id}`);
          emitEvent({ type: 'conversation_merged', targetId: existing.id, sourceId: lidDuplicate.id, brandId });
        }
      }
    }

    if (customerName) {
      db.prepare(`
        UPDATE conversations SET customer_name = ?, updated_at = ? WHERE id = ?
      `).run(customerName, now, existing.id);
    } else {
      db.prepare(`
        UPDATE conversations SET updated_at = ? WHERE id = ?
      `).run(now, existing.id);
    }
  } else if (direction === 'outbound' && isLid) {
    // fromMe + LID = likely a contact already tracked by real phone — skip to avoid ghost convos
    console.log(`${LOG_TAG} Skipping fromMe + LID (${normalizedPhone}), no existing conversation found`);
    return res.json({ ok: true, skipped: true, reason: 'fromMe with LID, no matching conversation' });
  } else {
    conversationId = randomId('conv');
    created = true;
    if (isLid) {
      // LID: store it as alias, not as the primary phone (it's not a real number)
      db.prepare(`
        INSERT INTO conversations (id, brand_id, channel, external_user_id, external_conversation_id,
          customer_phone, customer_name, phone_aliases, status, assigned_agent_id, priority,
          last_message_at, last_inbound_at, last_outbound_at, unread_count, created_at, updated_at)
        VALUES (?, ?, 'whatsapp', NULL, NULL, NULL, ?, ?, 'open', NULL, 'normal', NULL, NULL, NULL, 0, ?, ?)
      `).run(conversationId, brandId, customerName || null, normalizedPhone, now, now);
      console.log(`${LOG_TAG} Created conv ${conversationId} with LID ${normalizedPhone} as alias (no real phone yet)`);
    } else {
      db.prepare(`
        INSERT INTO conversations (id, brand_id, channel, external_user_id, external_conversation_id,
          customer_phone, customer_name, status, assigned_agent_id, priority,
          last_message_at, last_inbound_at, last_outbound_at, unread_count, created_at, updated_at)
        VALUES (?, ?, 'whatsapp', NULL, NULL, ?, ?, 'open', NULL, 'normal', NULL, NULL, NULL, 0, ?, ?)
      `).run(conversationId, brandId, normalizedPhone, customerName || null, now, now);

      // ─── Outbound phone → LID merge ───────────────────────────
      // If we just created a new conv from an outbound to a real phone,
      // check for existing LID-only conversations (customer_phone IS NULL)
      // that have the same WhatsApp contact. We can detect this because
      // Evolution sends the contact name as pushName even for outbound.
      // Merge them so we don't get duplicates (Charlles scenario).
      if (direction === 'outbound') {
        const contactName = pushName || data.pushName;
        if (contactName) {
          const lidConv = db.prepare(`
            SELECT * FROM conversations
            WHERE customer_phone IS NULL
              AND customer_name = ?
              AND channel = 'whatsapp'
            ORDER BY last_message_at DESC
            LIMIT 1
          `).get(contactName);

          if (lidConv) {
            // Merge: keep the LID conv (has all the history) and absorb the new phone conv
            const newConvMsgCount = 0; // just created, 0 messages inserted yet
            const lidMsgCount = stmts.countMessages.get(lidConv.id)?.total || 0;
            const keepId = lidMsgCount > 0 ? lidConv.id : conversationId;
            const mergeId = keepId === lidConv.id ? conversationId : lidConv.id;

            // Backfill the phone on the LID conv before merging
            db.prepare(`
              UPDATE conversations SET customer_phone = ?,
                phone_aliases = CASE WHEN phone_aliases IS NULL OR phone_aliases = '' THEN ? ELSE phone_aliases || ',' || ? END,
                updated_at = ? WHERE id = ?
            `).run(normalizedPhone, normalizedPhone, normalizedPhone, now, lidConv.id);

            const result = mergeConversations(keepId, mergeId);
            if (result.merged) {
              console.log(`${LOG_TAG} Outbound phone→LID merge: ${mergeId} into ${keepId} (name=${contactName}, phone=${normalizedPhone})`);
              conversationId = keepId;
              emitEvent({ type: 'conversation_merged', targetId: keepId, sourceId: mergeId, brandId });
            }
          }
        }
      }
    }
  }

  // ─── Dedup by external_message_id ─────────────────────────────────────
  let isDashboardDedup = false;
  if (externalMessageId) {
    const dup = stmts.findMsgByExternalId.get(conversationId, brandId, externalMessageId);
    if (dup) {
      if (direction === 'inbound' && media && ['image', 'document'].includes(media.media_type)) {
        const { routeInboundMessageDurably } = require('../lib/agent-router');
        routeInboundMessageDurably({
          messageId: dup.id,
          externalMessageId,
          conversationId,
          brandId,
          senderId: normalizedPhone,
          body,
          media,
          receivedAt: now,
        }).catch(err => console.warn(`${LOG_TAG} duplicate direct media recovery failed for ${dup.id}:`, err.message));
      }
      return res.json({ id: dup.id, conversationId, duplicate: true });
    }

    // Fallback dedup for outbound messages (dashboard operator sends via Evolution → WhatsApp echo returns)
    if (direction === 'outbound') {
      const recentOutbound = db.prepare(`
        SELECT id, body FROM messages 
        WHERE conversation_id = ? AND direction = 'outbound' AND external_message_id IS NULL AND datetime(created_at) > datetime('now', '-120 seconds')
        ORDER BY datetime(created_at) DESC LIMIT 5
      `).all(conversationId);
      
      const trimmedBody = body.trim();
      const match = recentOutbound.find(m => m.body.trim() === trimmedBody);
      if (match) {
        db.prepare('UPDATE messages SET external_message_id = ? WHERE id = ?').run(externalMessageId, match.id);
        console.log(`${LOG_TAG} Dedup matched outbound echo to local msg ${match.id}`);
        return res.json({ id: match.id, conversationId, duplicate: true });
      }
    }
  }

  // ─── Insert message ───────────────────────────────────────────────────
  const msgId = randomId('msg');
  const mediaJson = media ? JSON.stringify(media) : null;

  db.transaction(() => {
    db.prepare(`
      INSERT INTO messages (id, conversation_id, brand_id, direction, source, body, author_id, external_message_id, media_json, delivery_status, sender_id, sender_name, created_at)
      VALUES (?, ?, ?, ?, 'evolution', ?, NULL, ?, ?, ?, ?, ?, ?)
    `).run(msgId, conversationId, brandId, direction, body, externalMessageId || null, mediaJson, direction === 'outbound' ? 'sent' : null, normalizedPhone, pushName || null, now);

    if (direction === 'inbound') {
      db.prepare(`
        UPDATE conversations SET last_message_at = ?, last_inbound_at = ?, unread_count = unread_count + 1, updated_at = ? WHERE id = ?
      `).run(now, now, now, conversationId);
    } else {
      db.prepare(`
        UPDATE conversations SET last_message_at = ?, last_outbound_at = ?, updated_at = ? WHERE id = ?
      `).run(now, now, now, conversationId);
    }
  })();

  console.log(`${LOG_TAG} Evolution ingest: ${created ? 'new' : 'existing'} conv ${conversationId}, msg ${msgId}, from ${normalizedPhone} (${pushName || 'unknown'})`);

  // ── Fetch profile picture (fire-and-forget for new conversations) ────
  if (created && normalizedPhone && !isLid) {
    const instanceName = Object.entries(EVOLUTION_INSTANCE_BRAND_MAP)
      .find(([, brand]) => brand === brandId)?.[0] || brandId;
    const { fetchProfilePic } = require('../lib/evolution-client');
    fetchProfilePic(instanceName, normalizedPhone).then(picUrl => {
      if (picUrl) {
        db.prepare('UPDATE conversations SET profile_pic_url = ? WHERE id = ?')
          .run(picUrl, conversationId);
        console.log(`${LOG_TAG} Profile pic saved for ${conversationId}: ${picUrl.substring(0, 80)}...`);
      }
    }).catch(err => {
      console.warn(`${LOG_TAG} Profile pic fetch failed for ${normalizedPhone}:`, err.message);
    });
  }

  // Push SSE event to connected dashboards (with full message + conversation metadata for in-place sidebar update)
  const updatedConv = stmts.getConversation.get(conversationId);
  emitEvent({
    type: created ? 'conversation_created' : 'message',
    conversationId,
    direction,
    brandId,
    message: {
      id: msgId,
      conversation_id: conversationId,
      brand_id: brandId,
      direction,
      source: 'evolution',
      body,
      author_id: null,
      media_json: mediaJson,
      delivery_status: direction === 'outbound' ? 'sent' : null,
      created_at: now,
    },
    // Conversation metadata for in-place sidebar update (avoids full refetch)
    conversation: updatedConv ? {
      id: updatedConv.id,
      status: updatedConv.status,
      customerName: updatedConv.customer_name,
      customerPhone: updatedConv.customer_phone,
      lastMessageAt: updatedConv.last_message_at,
      unreadCount: updatedConv.unread_count,
      lastMessagePreview: body,
      profilePicUrl: updatedConv.profile_pic_url,
      tags: updatedConv.tags_json ? JSON.parse(updatedConv.tags_json) : [],
    } : null,
  });

  // Personal financial confirmations use an exact-code protocol and are
  // consumed before generic Copilot/media paths. This prevents free-form,
  // unauthorized, expired or duplicate replies from reaching a broader agent.
  if (direction === 'inbound') {
    const financialDecision = handleFinancialApprovalReply({
      messageId: msgId,
      externalMessageId,
      conversationId,
      brandId,
      instance,
      senderId: normalizedPhone,
      body,
      quotedMessageId: whatsappContext.quotedMessageId,
    });
    if (financialDecision.handled) {
      if (financialDecision.confirmed) void processFinancialApprovalWork();
      if (!financialDecision.silent && financialDecision.reply) {
        void sendFinancialApprovalAcknowledgement({
          conversationId,
          brandId,
          instance,
          senderId: normalizedPhone,
        }, financialDecision.reply).catch(() => {
          console.warn(`${LOG_TAG} financial approval acknowledgement failed`);
        });
      }
      return res.status(201).json({
        id: msgId,
        conversationId,
        created,
        duplicate: false,
        source: 'evolution',
        financialApproval: true,
      });
    }
  }

  // NOTE: We no longer inject every message into the agent session here.
  // The incremental prompt system in generateSuggestion() handles sending
  // all pending messages when the operator clicks Copilot. This avoids
  // wasting tokens on messages the operator may not need help with.

  // Process audio/video through the legacy media pipeline. Images and PDFs are
  // handled by the central router below so they incur exactly one vision call.
  if (media && media.url && direction === 'inbound' && !['image', 'document'].includes(media.media_type)) {
    const { processMedia } = require('../lib/media-processor');
    const mediaFilePath = path.join(MEDIA_DIR, path.basename(media.url));
    const mediaType = media.media_type; // audio, image, video, document, sticker

    // Build recent conversation context for the media describer
    const conversationContext = recentConversationContext(conversationId);

    // Fire-and-forget: process and update message body
    processMedia(mediaFilePath, mediaType, { conversationContext }).then(description => {
      if (description) {
        const enrichedBody = `${body} ${description}`;
        db.prepare('UPDATE messages SET body = ? WHERE id = ?').run(enrichedBody, msgId);
        console.log(`${LOG_TAG} Media enriched msg ${msgId}: ${description.substring(0, 80)}...`);

        // Notify dashboard (agent context will be updated on next Copilot click)
        emitEvent({ type: 'message_update', conversationId, messageId: msgId, brandId });
      }
    }).catch(err => {
      console.warn(`${LOG_TAG} Media processing failed for msg ${msgId}:`, err.message);
    });
  }

  if (media && direction === 'inbound' && ['image', 'document'].includes(media.media_type)) {
    if (isOfxDocument(media)) {
      // OFX sent to a DM has no authorized Contador group and is never analyzed.
      return res.status(201).json({ id: msgId, conversationId, created, duplicate: false, source: 'evolution' });
    }
    const { routeInboundMessageDurably } = require('../lib/agent-router');
    routeInboundMessageDurably({
      messageId: msgId, externalMessageId, conversationId, brandId,
      senderId: normalizedPhone, body, media, receivedAt: now,
    }).catch(err => console.warn(`${LOG_TAG} agent router failed for ${msgId}:`, err.message));
  }

  res.status(201).json({
    id: msgId,
    conversationId,
    created,
    duplicate: false,
    source: 'evolution',
  });

  // ─── Auto-suggest / auto-respond (debounced — waits for user to stop typing) ─
  if (direction === 'inbound') {
    try {
      // The gate decides on percent, allowlist and business hours too: select them all.
      const settings = db.prepare(
        `SELECT auto_suggest, ${[...AUTO_RESPOND_SETTING_COLUMNS, ...TRIAGE_SETTING_COLUMNS].join(', ')} FROM copilot_settings WHERE brand_id = ?`
      ).get(brandId);

      if (settings?.auto_suggest || triageApplies(settings, Date.now())) {
        // Debounce: wait for user to stop sending messages before generating suggestion.
        // If another message arrives within DEBOUNCE_MS, the previous timer is cancelled.
        const DEBOUNCE_MS = media ? 12000 : 5000; // Longer for media (transcription delay)
        
        // Use conversationId as debounce key
        if (global._copilotDebounceTimers) {
          clearTimeout(global._copilotDebounceTimers[conversationId]);
        } else {
          global._copilotDebounceTimers = {};
        }

        global._copilotDebounceTimers[conversationId] = setTimeout(async () => {
          delete global._copilotDebounceTimers[conversationId];
          try {
            const conv = stmts.getConversation.get(conversationId);
            if (!conv || conv.status === 'closed' || conv.is_staff) return;
            // A person owns this conversation (takeover or handoff): the AI stays silent.
            if (HUMAN_OWNED_STATUSES.includes(conv.status)) return;

            const allMsgs = db.prepare(
              'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC'
            ).all(conversationId);

            // Outside team hours, limited triage replaces the model entirely.
            const triageNow = conv.channel === 'whatsapp' && triageApplies(settings, Date.now());
            if (!triageNow && !settings.auto_suggest) return;

            // Skip if last message is outbound (operator already replied).
            // Triage does its own check, which ignores the automatic greeting.
            const lastMsg = allMsgs[allMsgs.length - 1];
            if (!triageNow && lastMsg?.direction === 'outbound') return;

            emitEvent({ type: 'copilot_started', conversationId, brandId });

            let result;
            if (triageNow) {
              const prior = db.prepare(
                "SELECT MAX(created_at) AS at FROM suggestions WHERE conversation_id = ? AND model_name LIKE 'triage:%'"
              ).get(conversationId);
              result = buildTriageReply({ messages: allMsgs, nowMs: Date.now(), alreadyTriagedAt: prior?.at });
            } else {
              const { generateSuggestion } = require('../lib/copilot');
              let acctData = null;
              try { const convText = allMsgs.map(mm => mm.body || '').join(' | '); acctData = await resolveCustomerData(conv.customer_phone, brandId, convText); } catch (e) {}
              result = await generateSuggestion(conv, allMsgs, acctData ? { userData: acctData } : undefined);
            }
            // generateSuggestion returns { text, model, waiting?, noReply?, tags? }
            if (!result?.text || result.waiting || result.noReply) return;

            // A person may have taken over or escalated while the model ran: `conv`
            // above is stale. Re-read it and persist and send nothing if so.
            const liveConv = stmts.getConversation.get(conversationId);
            if (!liveConv || HUMAN_OWNED_STATUSES.includes(liveConv.status)) return;

            console.log(`${LOG_TAG} [auto-suggest] ${conversationId}: "${result.text.substring(0, 60)}..."`);

            // Save suggestion to DB
            const sugId = randomId('sug');
            const sugNow = nowIso();
            db.prepare(`
              INSERT INTO suggestions (id, conversation_id, brand_id, status, suggestion_text, model_name, created_at, updated_at, decided_by, decided_at)
              VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, NULL, NULL)
            `).run(sugId, conversationId, brandId, result.text, result.model, sugNow, sugNow);

            // Notify dashboard of the new suggestion
            emitEvent({
              type: 'auto_suggestion',
              conversationId,
              brandId,
              suggestion: result.text,
              suggestionId: sugId,
              model: result.model,
            });

            // Auto-respond gate (phase 4) — fail-closed: flag + allowlist/percent +
            // escalation triggers + business hours all decided in one pure function.
            // With triage mode on, a triage template in 'send' mode is the only
            // thing that may leave without a person.
            const mode = triageMode(settings);
            const gate = mode !== 'off' && !(triageNow && mode === 'send')
              ? { allow: false, reason: `triage_${mode}_hold` }
              : evaluateAutoRespond({
                conv: liveConv,
                lastInboundText: result.sessionText || body,
                suggestion: { text: result.text, model: result.model, tags: result.tags },
                settings,
                nowMs: Date.now(),
              });
            if (!gate.allow) {
              if (settings.auto_respond) {
                console.log(`${LOG_TAG} [auto-respond] held for ${conversationId}: ${gate.reason}`);
              }
            } else {
              const { sendText, sendPresence } = require('../lib/evolution-client');
              const customerPhone = conv.customer_phone || (conv.channel === 'whatsapp' && conv.phone_aliases ? `${conv.phone_aliases.split(',')[0]}@lid` : null);
              if (customerPhone && (conv.channel === 'whatsapp' || conv.channel === 'whatsapp-group')) {
                // Resolve the Evolution API instance name for this brand
                const instanceName = Object.entries(EVOLUTION_INSTANCE_BRAND_MAP)
                  .find(([, brand]) => brand === brandId)?.[0] || brandId;
                // Humanize: show "typing…" then wait before sending (best-effort).
                if (gate.typing) { await sendPresence(instanceName, customerPhone, 'composing', gate.delayMs || 0); }
                if (gate.delayMs) { await new Promise(r => setTimeout(r, Math.min(gate.delayMs, 9000))); }
                // The typing delay is long enough for a takeover: check again right before sending.
                if (isConversationHumanOwned(db, conversationId)) {
                  console.log(`${LOG_TAG} [auto-respond] held for ${conversationId}: human_owned`);
                  return;
                }
                console.log(`${LOG_TAG} [auto-respond] sending (${gate.reason}) to ${conversationId} after ${gate.delayMs}ms`);
                await sendText(instanceName, customerPhone, result.text);

                // Save outbound message
                const outMsgId = randomId('msg');
                const outNow = nowIso();
                db.prepare(`
                  INSERT INTO messages (id, conversation_id, brand_id, direction, source, body, author_id, external_message_id, delivery_status, created_at)
                  VALUES (?, ?, ?, 'outbound', 'auto-respond', ?, NULL, NULL, 'sent', ?)
                `).run(outMsgId, conversationId, brandId, result.text, outNow);

                db.prepare('UPDATE conversations SET last_message_at = ?, last_outbound_at = ?, updated_at = ? WHERE id = ?')
                  .run(outNow, outNow, outNow, conversationId);

                // Mark suggestion as accepted
                db.prepare('UPDATE suggestions SET status = ?, decided_by = ?, decided_at = ?, updated_at = ? WHERE id = ?')
                  .run('accepted', 'auto-respond', outNow, outNow, sugId);

                const autoConv = stmts.getConversation.get(conversationId);
                emitEvent({
                  type: 'message',
                  conversationId,
                  direction: 'outbound',
                  brandId,
                  message: {
                    id: outMsgId,
                    conversation_id: conversationId,
                    brand_id: brandId,
                    direction: 'outbound',
                    source: 'auto-respond',
                    body: result.text,
                    author_id: null,
                    media_json: null,
                    delivery_status: 'sent',
                    created_at: outNow,
                  },
                  conversation: autoConv ? {
                    id: autoConv.id,
                    status: autoConv.status,
                    customerName: autoConv.customer_name,
                    customerPhone: autoConv.customer_phone,
                    lastMessageAt: autoConv.last_message_at,
                    unreadCount: autoConv.unread_count,
                    lastMessagePreview: result.text,
                    profilePicUrl: autoConv.profile_pic_url,
                    tags: autoConv.tags_json ? JSON.parse(autoConv.tags_json) : [],
                  } : null,
                });
                console.log(`${LOG_TAG} [auto-respond] Sent to ${customerPhone} via ${instanceName}: "${result.text.substring(0, 60)}..."`);
              }
            }
          } catch (err) {
            console.warn(`${LOG_TAG} [auto-suggest] Failed for ${conversationId}:`, err.message);
            emitEvent({ type: 'copilot_failed', conversationId, brandId, error: err.message });
          }
        }, DEBOUNCE_MS);
      }
    } catch (err) {
      // Non-blocking — log and continue
      console.warn(`${LOG_TAG} [auto-suggest] Settings check failed:`, err.message);
    }
  }
});

module.exports = router;
