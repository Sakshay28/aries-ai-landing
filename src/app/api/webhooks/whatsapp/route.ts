// ═══════════════════════════════════════════════════════════
// 📥 Meta WhatsApp Webhook Handler (Multi-Tenant)
// ═══════════════════════════════════════════════════════════
// Handles Meta's webhook verification handshake (GET) and
// processes incoming messages and status updates (POST).
// Uses after() to keep responses under Meta's 5s timeout.
// ═══════════════════════════════════════════════════════════

import { NextRequest, NextResponse, after } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { isDuplicateMessage, getRedisClient, acquireOffHoursLock, acquireOnceNotice } from '@/lib/redis/client';
import { createPaymentLink } from '@/lib/payments/razorpay-links';
import { retrieveRelevantDocs, retrieveRelevantMedia, TEXT_KNOWLEDGE_DOC_FILTER } from '@/lib/ai/rag';
import { getShopifyContext, renderShopifyContextForPrompt, reconcileProductLinks, resolveMatchedProductByHandle } from '@/lib/shopify/aiContext';
import { getShiprocketContext, renderShiprocketContextForPrompt } from '@/lib/shiprocket/aiContext';
import { ORDER_CONFIRMATION_PAYLOAD_PREFIX, ORDER_CONFIRMATION_BUTTON_LABELS } from '@/lib/shopify/templates';
import { renderOrderConfirmationCopy, type OrderConfirmationCopyKey } from '@/lib/shopify/orderConfirmationCopy';
import { isDailyReportRequest, requestedReportDayOffset, generateDailyReport, formatDailyReportMessage } from '@/lib/reports/dailyReport';
import { appendBookingRow } from '@/lib/integrations/google-sheets';
import { parseAllMetaMessages, sendTextMessage, sendMediaMessage, sendMediaMessageById, uploadMediaToMeta, sendInteractiveButtonsMessage, sendInteractiveUrlButtonMessage, getMediaUrl, markMessageAsRead, sendTypingIndicator, isCtwaReferral, type ParsedMetaMessage } from '@/lib/meta/service';
import { sendBusinessEvent, triggerEscalationAlert, summarizeStatus, resolveOrCreateConversation } from '@/lib/whatsapp/businessNotify';
import { normalizePhoneNumber, isSamePhoneNumber } from '@/lib/whatsapp/phone';
import { sanitizeName } from '@/lib/utils/name';
import { greetingName } from '@/lib/utils/contact-name';
import { isSafeWebhookUrl } from '@/lib/utils/ssrf';
import { processMessageWithAI, isHumanHandoffRequest } from '@/lib/ai/engine';
import { kwWordMatch, pickScriptedReply, allowStatusUpdate, hasActiveFlow, shouldAutoResumeBotPause, resolveWebhookFailure } from '@/lib/webhook/decisions';
import type { ChatMediaMeta } from '@/lib/types';
import { checkSenderRateLimit } from '@/lib/abuse/prevention';
import { checkAICostLimit, checkDailyAICostLimit, AI_FALLBACK_MESSAGE } from '@/lib/billing/costProtection';
import { getTenantByPhoneNumberId, getTenantConfig } from '@/lib/tenant/manager';
import { isPlanPaused } from '@/lib/tenant/pause';
import { decryptToken } from '@/lib/utils/crypto';
import { matchWebhookSecret } from '@/lib/meta/webhookSecret';
import { classifyMessageAge } from '@/lib/meta/messageAge';
import { runFlowsForMessage } from '@/lib/flows/engine';
import { fireIntegrations, createBookingPaymentLink } from '@/lib/integrations/runner';
import { MicrosoftExcelWorkerService } from '@/lib/integrations/microsoft-excel-worker';
import { GoogleSheetsWorkerService } from '@/lib/integrations/google-sheets-worker';
import { sendLeadAssignedEmail } from '@/lib/email/service';
import { scheduleFollowUp, cancelLeadFollowUps } from '@/lib/followup/engine';
import { randomUUID } from 'crypto';
import { triggerCapiEvent } from '@/lib/integrations/capi-trigger';
import { processCtwaLead, getCampaignContextForAI } from '@/lib/meta-ads/attribution';
import { notifyAdmin } from '@/lib/alerts/admin';
import { noteSendFailure, noteSendSuccess } from '@/lib/whatsapp/credentialHealth.server';
import { sendBookingAlertEmail } from '@/lib/alerts/bookingEmail';
import { isCoexistenceChange, handleCoexistenceWebhook } from '@/lib/webhook/coexistence';
import { claimForAriesCommand } from '@/lib/webhook/ariesCommand';
import { forwardToAriesCover } from '@/lib/webhook/ariesCover';
import { storageRefUrl, toSignedMediaUrl } from '@/lib/utils/storage';
import { NOT_PLATFORM_ALERT_FILTER } from '@/lib/whatsapp/platformSend';
import { triggerAutomations, cancelLeadAutomations } from '@/lib/automations/engine';
import { resolveBookingVariables } from '@/lib/automations/variables';
import { zonedDateTimeToUtc } from '@/lib/utils/datetime';
import * as Sentry from '@/lib/sentry-stub';
import { calculateLeadScore } from '@/lib/scoring/lead-scoring-engine';
import { logScoringEvents, logStatusChange } from '@/lib/scoring/event-logger';
import { normalizeIndustry } from '@/lib/scoring/industry-profiles';
import { shouldRunAIAnalysis } from '@/lib/scoring/cost-optimizer';

// Infer WhatsApp media type from a stored URL's file extension.
// Used so scripted replies and the welcome media can carry videos/docs
// without needing a separate media_type column in the DB.
function mediaTypeFromUrl(url: string): 'image' | 'video' | 'document' {
  const lower = url.toLowerCase().split('?')[0];
  if (/\.(mp4|mov|webm|m4v|avi)$/.test(lower)) return 'video';
  if (/\.(pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md|csv)$/.test(lower)) return 'document';
  return 'image';
}


// ── GET: Webhook Verification Handshake ──
export async function GET(req: NextRequest) {
  const mode = req.nextUrl.searchParams.get('hub.mode');
  const token = req.nextUrl.searchParams.get('hub.verify_token');
  const challenge = req.nextUrl.searchParams.get('hub.challenge');

  if (mode === 'subscribe' && token) {
    // 1. Check global system verification token (accept both env var names)
    const systemVerifyToken = process.env.META_VERIFY_TOKEN || process.env.WHATSAPP_VERIFY_TOKEN;
    if (systemVerifyToken && token === systemVerifyToken) {
      console.log('✅ Meta Webhook: Verified via global system token.');
      return new Response(challenge, { status: 200 });
    }

    // 2. Fallback: Search tenants for matching token
    const { data: tenant } = await supabaseAdmin
      .from('tenants')
      .select('id')
      .eq('wa_verify_token', token)
      .eq('is_active', true)
      .limit(1)
      .maybeSingle();

    if (tenant) {
      console.log(`✅ Meta Webhook: Verified via tenant token (Tenant: ${tenant.id}).`);
      return new Response(challenge, { status: 200 });
    }
  }

  console.warn(`⚠️ Meta Webhook: verification handshake failed. Mode: ${mode}, Token: ${token}`);
  return new Response('Forbidden', { status: 403 });
}

// ── POST: Event Event Dispatcher ──
export async function POST(req: NextRequest) {
  const signature = req.headers.get('x-hub-signature-256') ?? '';
  const rawBody = await req.text();

  let body: Record<string, any>;
  try {
    body = JSON.parse(rawBody);
  } catch (err) {
    console.error('❌ Meta Webhook: failed to parse JSON body:', err);
    return NextResponse.json({ ok: true }); // Always return 200 to prevent retries
  }

  // ── Per-tenant app secret verification ──────────────────────────────────────
  // Each client has their own Meta Developer App with a different App Secret.
  // We identify the tenant by phone_number_id FIRST, then verify with their secret.
  // Falls back to the global META_APP_SECRET env var for backward compatibility.
  const phoneNumberId =
    body?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id as string | undefined;

  const platformSecret = process.env.META_APP_SECRET ?? '';
  let appSecretToUse = platformSecret;

  if (phoneNumberId) {
    const redis = getRedisClient();
    const secretCacheKey = `app_secret:${phoneNumberId}`;
    let cachedSecret: string | null = null;

    if (redis) {
      try { cachedSecret = await redis.get(secretCacheKey); } catch {}
    }

    if (cachedSecret) {
      appSecretToUse = cachedSecret;
    } else {
      const { data: tenantRow } = await supabaseAdmin
        .from('tenants')
        .select('wa_app_secret')
        .eq('wa_phone_number_id', phoneNumberId)
        .maybeSingle();

      if (tenantRow?.wa_app_secret) {
        try {
          const decrypted = decryptToken(tenantRow.wa_app_secret as string);
          if (decrypted) {
            appSecretToUse = decrypted;
            if (redis) redis.set(secretCacheKey, decrypted, 'EX', 300).catch(() => {});
          }
        } catch {
          // Fall through to global secret
        }
      }
    }
  }

  // Signature verification: verify when we have a secret, warn-and-continue when we don't.
  // Previously this hard-rejected when META_APP_SECRET was missing, which silently
  // killed ALL replies whenever the env var wasn't set.
  if (appSecretToUse) {
    // A secret is configured → require a signature that is BOTH present AND valid.
    // The previous `signature && !verify` form let an attacker bypass verification
    // entirely just by omitting the x-hub-signature-256 header (signature falsy →
    // condition short-circuits to false → request accepted unsigned).
    const matched = matchWebhookSecret(rawBody, signature, appSecretToUse, platformSecret);
    if (!matched) {
      console.warn('❌ Meta Webhook: missing or invalid signature for phone_number_id:', phoneNumberId);
      return new Response('Unauthorized', { status: 401 });
    }
    if (matched === 'platform' && appSecretToUse !== platformSecret) {
      console.warn('⚠️ Meta Webhook: tenant wa_app_secret is stale — signature matched the platform app secret for phone_number_id:', phoneNumberId);
    }
  } else {
    // No secret configured at all.
    // In production, reject unsigned requests — a missing secret is a misconfiguration,
    // not an expected operating mode. In development, warn and continue.
    if (process.env.NODE_ENV === 'production') {
      console.error('❌ Meta Webhook: META_APP_SECRET not set and no per-tenant wa_app_secret found — rejecting unsigned request in production.');
      return new Response('Unauthorized', { status: 401 });
    }
    console.warn('⚠️ META_APP_SECRET not set — skipping signature verification (development only). Set META_APP_SECRET in Vercel env vars.');
  }

  // ── Coexistence events (smb_message_echoes / history / smb_app_state_sync) ──
  // These are only emitted for numbers onboarded via Coexistence. The normal
  // parser returns null for them, so they were silently dropped before. Route
  // them to their dedicated handlers and return 200 immediately. The live
  // inbound/status/reaction path below is left completely untouched.
  const change = body?.entry?.[0]?.changes?.[0];
  if (isCoexistenceChange(change?.field, change?.value)) {
    after(async () => {
      try {
        await handleCoexistenceWebhook(change?.field, change?.value);
      } catch (err) {
        console.error('❌ Coexistence webhook processing error:', err);
        Sentry.captureException(err);
      }
    });
    return NextResponse.json({ ok: true });
  }

  // Parse Meta Payload — a single webhook call can carry more than one message
  // or status update (e.g. two messages sent moments apart on a flaky
  // connection), so this returns everything in the payload, not just the first.
  const parsedList = parseAllMetaMessages(body);
  if (parsedList.length === 0) {
    return NextResponse.json({ ok: true });
  }

  // Message-age guard (see src/lib/meta/messageAge.ts). Meta re-delivers failed
  // webhooks for up to 7 days, so late messages are real customer messages, not
  // replays — those are stopped by the UNIQUE(wa_message_id) insert gate. Late
  // ones are saved for staff but get no AI reply; > 7 days is rejected.
  // Status updates don't carry a user-level timestamp — skip the check for those.
  // An expired item only drops itself — siblings in the same batch still get processed.
  const delayedIds = new Set<string>();
  const freshList = parsedList.filter((parsed) => {
    if (!parsed.isStatusUpdate && parsed.timestamp) {
      const age = classifyMessageAge(parsed.timestamp);
      const ageSecs = Math.round(Math.abs(Date.now() - parsed.timestamp) / 1000);
      if (age === 'expired') {
        console.warn(`⏱️ Meta Webhook: expired message rejected (age=${ageSecs}s), phone_number_id=${parsed.appPhoneId}`);
        return false; // return 200 so Meta doesn't retry
      }
      if (age === 'delayed') {
        console.warn(`⏱️ Meta Webhook: delayed message (age=${ageSecs}s) — saving without AI reply, phone_number_id=${parsed.appPhoneId}`);
        delayedIds.add(parsed.messageId);
      }
    }
    return true;
  });

  if (freshList.length === 0) {
    return NextResponse.json({ ok: true });
  }

  // Defer heavy execution using Next.js after() to return 200 quickly
  after(async () => {
    // Content approvals on the platform number belong to Fourvia Studio; the
    // ids it claims never reach the bot. Never throws (see ariesCommand.ts).
    const forCommand = await claimForAriesCommand(freshList).catch(() => new Set<string>());
    // Cover passes are sent from the platform number too: Fourvia Pass gets their
    // delivery statuses, and claims replies from its own guests. Never throws.
    const forCover = await forwardToAriesCover(freshList, forCommand).catch(() => new Set<string>());
    // Sequential, and each item's failure is isolated — one bad message must
    // not block the rest of the batch from being processed.
    for (const parsed of freshList) {
      if (forCommand.has(parsed.messageId) || forCover.has(parsed.messageId)) continue;
      try {
        await processWebhookAsync(parsed, { delayed: delayedIds.has(parsed.messageId) });
      } catch (err) {
        console.error('❌ Meta Webhook processing error:', err);
      }
    }
    // Drain the sync queues for any jobs enqueued by the DB triggers above.
    // These MUST be awaited: after() freezes/kills the serverless instance once
    // this callback returns, so a fire-and-forget drain gets suspended mid-flight
    // — leaving already-claimed jobs orphaned in status='processing' forever
    // (the incident that stalled Google Sheets sync for 25 days). The claim RPC's
    // visibility-timeout reclaim is the backstop; awaiting is the primary fix.
    await MicrosoftExcelWorkerService.processQueue('webhook', 10).catch(err =>
      console.error('⚠️ Excel sync drain error (non-fatal):', err)
    );
    await GoogleSheetsWorkerService.processQueue('webhook', 10).catch(err =>
      console.error('⚠️ Google Sheets sync drain error (non-fatal):', err)
    );
  });

  return NextResponse.json({ ok: true });
}

// ── Async Process Webhook Payload ──
async function processWebhookAsync(parsed: ParsedMetaMessage, { delayed = false }: { delayed?: boolean } = {}) {
  if (parsed.isStatusUpdate) {
    await handleStatusUpdate(parsed);
    return;
  }

  if (parsed.isReaction) {
    await handleIncomingReaction(parsed);
    return;
  }

  await handleIncomingMessage(parsed, { delayed });
}

// The Fourvia Chat platform number sends staff alerts for EVERY client and receives
// their replies. Identify it so cross-tenant staff replies aren't treated as
// customer conversations.
function isPlatformTenant(tenant: { wa_phone_number_id?: string | null; business_name?: string | null }): boolean {
  const platformId = process.env.PLATFORM_WA_PHONE_NUMBER_ID;
  return (!!platformId && tenant.wa_phone_number_id === platformId)
    || tenant.business_name === 'Aries AI';
}

// True if `phone` is the staff_phone/manager_phone of ANY tenant. Cached 60s so
// the platform webhook doesn't re-query on every inbound message.
let _knownStaffCache: { set: Set<string>; at: number } | null = null;
async function isKnownStaffNumber(phone: string): Promise<boolean> {
  if (!_knownStaffCache || Date.now() - _knownStaffCache.at > 60_000) {
    const { data } = await supabaseAdmin.from('tenants').select('staff_phone, manager_phone, notify_phone');
    const set = new Set<string>();
    for (const t of data ?? []) {
      if (t.staff_phone) set.add(normalizePhoneNumber(t.staff_phone));
      if (t.manager_phone) set.add(normalizePhoneNumber(t.manager_phone));
      if (t.notify_phone) {
        for (const p of t.notify_phone.split(',')) {
          const norm = normalizePhoneNumber(p.trim());
          if (norm) set.add(norm);
        }
      }
    }
    _knownStaffCache = { set, at: Date.now() };
  }
  return _knownStaffCache.set.has(phone);
}

// ── Inbound Message Processing ──
async function handleIncomingMessage(msg: ParsedMetaMessage, { delayed = false }: { delayed?: boolean } = {}) {
  if (!msg.messageId || !msg.fromPhone || !msg.appPhoneId) {
    console.warn('⚠️ Meta Webhook: skipping message with missing identifiers');
    return;
  }

  const _t0 = Date.now();
  const perf = (label: string) => console.log(`[PERF] ${label}: +${Date.now() - _t0}ms`);

  // 1. Dedup + Tenant lookup in PARALLEL — saves ~50-100ms vs sequential
  const [isDup, tenant] = await Promise.all([
    isDuplicateMessage(msg.messageId),
    getTenantByPhoneNumberId(msg.appPhoneId),
  ]);
  perf('dedup+tenant');

  if (isDup) {
    console.log(`⚡ Meta Webhook: duplicate message skipped early: ${msg.messageId}`);
    return;
  }
  if (!tenant) {
    console.error(`❌ Meta Webhook: no tenant found with wa_phone_number_id="${msg.appPhoneId}"`);
    return;
  }

  console.log(`✅ Meta Webhook: tenant resolved: ${tenant.business_name} (${tenant.id})`);

  // Decrypt token ONCE — reused for read receipt, media, AI reply, off-hours, booking
  const decryptedAccessToken = decryptToken(tenant.wa_access_token);

  // 2b. Mark message as read immediately (triggers blue ticks on sender's phone)
  if (decryptedAccessToken && tenant.wa_phone_number_id) {
    markMessageAsRead(decryptedAccessToken, tenant.wa_phone_number_id, msg.messageId).catch(() => {});
  }

  // 3. Resolve Media URL if this is a media message
  // CRITICAL: Meta's media URLs are temporary signed S3 URLs that expire in ~5 minutes.
  // We MUST download the binary and re-upload to Supabase Storage for a permanent URL.
  // Without this, all images/videos/audio in the inbox appear broken after a few minutes.
  let content = msg.text;
  let resolvedMediaUrl: string | null = null;

  if (msg.mediaId) {
    if (decryptedAccessToken) {
      try {
        // Step 1: Get the temporary Meta URL (the URL itself needs auth to download)
        const tempUrl = await getMediaUrl(decryptedAccessToken, msg.mediaId);

        if (tempUrl) {
          // Step 2: Download the actual media binary from Meta (requires Bearer token)
          const mimeType = msg.mediaMimeType || 'application/octet-stream';
          let ext = mimeType.split('/')[1]?.split(';')[0]?.split('+')[0] || 'bin';
          // Normalize common extensions
          if (ext === 'mpeg') ext = 'mp3';
          if (ext === 'quicktime') ext = 'mov';
          if (ext === 'x-m4a') ext = 'm4a';

          const mediaResp = await fetch(tempUrl, {
            headers: { 'Authorization': `Bearer ${decryptedAccessToken}` },
            signal: AbortSignal.timeout(20000),
          });

          if (mediaResp.ok) {
            // Step 3: Upload to Supabase Storage (whatsapp-media bucket)
            const mediaBuffer = await mediaResp.arrayBuffer();
            const storagePath = `${tenant.id}/${msg.mediaId}.${ext}`;

            const { data: uploadData, error: uploadErr } = await supabaseAdmin.storage
              .from('whatsapp-media')
              .upload(storagePath, mediaBuffer, {
                contentType: mimeType,
                upsert: true,
                cacheControl: '31536000', // 1 year cache
              });

            if (!uploadErr && uploadData) {
              // Step 4: Persist a durable reference. whatsapp-media is PRIVATE —
              // the dashboard renders it via /api/media/{id}/stream.
              resolvedMediaUrl = storageRefUrl('whatsapp-media', storagePath);
              content = msg.mediaCaption || msg.text || `[${msg.type}]`;
              console.log(`📸 Media stored permanently: whatsapp-media ${storagePath}`);
            } else {
              // Upload failed — fallback to temp URL (will expire but better than blank)
              resolvedMediaUrl = tempUrl;
              content = msg.mediaCaption || msg.text || `[${msg.type}]`;
              console.warn(`⚠️ Media storage upload failed (${uploadErr?.message}), using temp URL`);
            }
          } else {
            // Download from Meta failed
            console.error(`❌ Media download from Meta failed: ${mediaResp.status}`);
            resolvedMediaUrl = tempUrl; // still store temp URL as fallback
            content = msg.text || `[${msg.type}]`;
          }
        }
      } catch (mediaErr) {
        console.error('❌ Media pipeline error:', (mediaErr as Error).message);
        // Don't throw — process the message without media rather than failing entirely
        content = msg.text || `[${msg.type}]`;
      }
    }
  }

  // For messages Meta couldn't deliver (type:"unsupported"), persist WHY alongside
  // the marker so the inbox shows a useful reason instead of a blank placeholder.
  // ChatArea matches on the "[unsupported]" prefix, so appending the reason is safe.
  if (msg.type === 'unsupported' && msg.errorReason) {
    content = `[unsupported]: ${msg.errorReason}`;
  }

  const cleanPhone = normalizePhoneNumber(msg.fromPhone);
  const staffPhone = normalizePhoneNumber(tenant.staff_phone);
  const managerPhone = normalizePhoneNumber(tenant.manager_phone);
  const notifyPhones = (tenant.notify_phone || '').split(',').map(p => normalizePhoneNumber(p.trim())).filter(Boolean);
  const isOwnStaffNumber = !!cleanPhone && (cleanPhone === staffPhone || cleanPhone === managerPhone || notifyPhones.includes(cleanPhone));

  // Static staff-portal reply is reserved for genuine control interactions only
  // (an ack / keepalive / "got it" button or text). Anything else — a staff member
  // typing a real question, running a demo, testing the booking flow — falls through
  // to the normal customer AI conversation below, same as any other sender. Outbound
  // alert delivery (businessNotify.ts) reads tenant.staff_phone/manager_phone directly
  // and is completely independent of this inbound routing decision, so alerts keep
  // arriving either way.
  const isStaffControlMessage =
    (msg.buttonId?.startsWith('ack_notification:') ?? false) ||
    msg.buttonId === 'staff_keepalive_confirm' ||
    msg.buttonId === 'got_it' ||
    msg.text?.toLowerCase() === 'got it';

  let isStaffMessage = false;
  if (isOwnStaffNumber) {
    isStaffMessage = isStaffControlMessage;
  } else if (cleanPhone && isPlatformTenant(tenant) && await isKnownStaffNumber(cleanPhone)) {
    isStaffMessage = isStaffControlMessage;
  }

  // Paused accounts fall straight through to the store-and-stop block below.
  const accountPaused = isPlanPaused(tenant.plan_status);

  // Early Intercept for Staff Alert Acknowledgements & Keepalives
  if (isStaffMessage && !accountPaused) {
    const role = (cleanPhone === staffPhone) ? 'staff' : 'manager';
    const conversationId = await resolveOrCreateConversation(tenant.id, cleanPhone, role);

    // 1. Log incoming staff message to database so it shows in Live Chat
    if (conversationId) {
      await supabaseAdmin.from('messages').insert({
        tenant_id: tenant.id,
        conversation_id: conversationId,
        direction: 'inbound',
        content: content || '[Staff Interaction]',
        message_type: msg.type === 'interactive' || msg.type === 'button' ? 'interactive' : 'text',
        channel: 'whatsapp',
        sender_id: cleanPhone,
        status: 'delivered',
        ai_generated: false,
        wa_message_id: msg.messageId,
      }).then(null, (e) => console.error('[webhook] failed to log staff inbound:', e.message));
    }

    let replyText = '';

    if (msg.buttonId && msg.buttonId.startsWith('ack_notification:')) {
      const notificationId = msg.buttonId.split(':')[1];
      if (notificationId) {
        const { data: updatedNotif, error: ackErr } = await supabaseAdmin
          .from('business_notifications')
          .update({
            acknowledged_at: new Date().toISOString(),
            acknowledged_by: cleanPhone,
            escalation_stage: 'acknowledged',
          })
          .eq('id', notificationId)
          .select('id, title')
          .maybeSingle();

        if (ackErr) {
          console.error('[webhook] Acknowledging notification failed:', ackErr.message);
        } else if (updatedNotif) {
          console.log(`[webhook] Notification ${notificationId} acknowledged by ${role} (${cleanPhone})`);
          replyText = `✅ *Alert Acknowledged*\n\nThank you! You have acknowledged the alert: "${updatedNotif.title}".\n\nNo further escalations will be triggered.`;
        }
      }
    } else if (msg.buttonId === 'staff_keepalive_confirm' || msg.buttonId === 'got_it' || msg.text?.toLowerCase() === 'got it') {
      replyText = `✅ *Keepalive Confirmed*\n\nYour alert session is active. You will continue to receive real-time updates.`;
    } else {
      const businessName = (tenant as any).business_name || 'your business';
      replyText =
        `👋 Hi! You're connected to the *${businessName}* staff portal.\n\n` +
        `🔔 *Booking alerts are active* — you'll receive a WhatsApp message here every time a customer confirms a reservation.\n\n` +
        `You're all set! No action needed. 🎉`;
    }

    // 2. Send text message back to staff and log outbound reply to database
    if (replyText && decryptedAccessToken && tenant.wa_phone_number_id) {
      try {
        const sendResult = await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id, cleanPhone, replyText);
        if (conversationId && sendResult.messageId) {
          await supabaseAdmin.from('messages').insert({
            tenant_id: tenant.id,
            conversation_id: conversationId,
            direction: 'outbound',
            content: replyText,
            message_type: 'text',
            channel: 'whatsapp',
            status: 'sent',
            wa_message_id: sendResult.messageId,
            ai_generated: false,
          });
        }
      } catch (e) {
        console.error('[webhook] staff reply failed:', (e as Error).message);
      }
    }
    return;
  }

  // ── Order-confirmation button tap (customer) ────────────────────────────
  // Recovers the Shopify order id directly from the button payload (see
  // src/lib/shopify/notify.ts — order_confirm:/order_cancel:/order_change:
  // payloads are attached per-send, not baked into the template). Deliberately
  // outside the staff-message block above: the tapper here is the customer.
  if (msg.buttonId && !accountPaused) {
    const buttonId = msg.buttonId;
    const orderActionEntry = (Object.entries(ORDER_CONFIRMATION_PAYLOAD_PREFIX) as Array<[keyof typeof ORDER_CONFIRMATION_PAYLOAD_PREFIX, string]>)
      .find(([, prefix]) => buttonId.startsWith(prefix));

    if (orderActionEntry) {
      const [action, prefix] = orderActionEntry;
      const shopifyOrderId = Number(buttonId.slice(prefix.length));

      if (!Number.isFinite(shopifyOrderId)) {
        console.warn(`[webhook] malformed order-confirmation button payload: ${buttonId}`);
        return;
      }

      const { data: order } = await supabaseAdmin
        .from('shopify_orders')
        .select('id, order_number, phone, total_price, currency, lead_id, confirmation_status')
        .eq('tenant_id', tenant.id)
        .eq('shopify_id', shopifyOrderId)
        .maybeSingle();

      // Shopify order ids are sequential/guessable (unlike ack_notification:<uuid>) —
      // verify the tapper is actually this order's customer before acting on it.
      if (!order || normalizePhoneNumber(order.phone || '') !== cleanPhone) {
        console.warn(`[webhook] order-confirmation tap: phone mismatch or order not found (tenant=${tenant.id}, shopify_order=${shopifyOrderId})`);
        return;
      }

      const orderLabel = order.order_number || `#${shopifyOrderId}`;
      const customerName = order.lead_id
        ? (await supabaseAdmin.from('leads').select('name').eq('id', order.lead_id).maybeSingle()).data?.name
        : null;
      const copyVars = { customer_name: greetingName(customerName || null), order_id: String(orderLabel) };
      const copyKeyByAction: Record<string, OrderConfirmationCopyKey> = {
        confirm: 'confirm',
        cancel: 'cancel',
        change: 'change_request',
      };
      const ackTextByAction: Record<string, string> = {
        confirm: renderOrderConfirmationCopy(tenant, copyKeyByAction.confirm, copyVars),
        cancel: renderOrderConfirmationCopy(tenant, copyKeyByAction.cancel, copyVars),
        change: renderOrderConfirmationCopy(tenant, copyKeyByAction.change, copyVars),
      };
      const buttonLabelByAction: Record<string, string> = {
        confirm: ORDER_CONFIRMATION_BUTTON_LABELS.confirm,
        cancel: ORDER_CONFIRMATION_BUTTON_LABELS.cancel,
        change: ORDER_CONFIRMATION_BUTTON_LABELS.change,
      };

      // Only act (status transition + staff alert) once — a repeat tap on an
      // already-answered order is a no-op beyond re-sending the ack text.
      if (order.confirmation_status === 'pending') {
        const newStatus = action === 'confirm' ? 'confirmed' : action === 'cancel' ? 'cancel_requested' : 'change_requested';
        await supabaseAdmin.from('shopify_orders')
          .update({ confirmation_status: newStatus, confirmation_responded_at: new Date().toISOString() })
          .eq('id', order.id);

        sendBusinessEvent({
          tenantId: tenant.id,
          eventType: 'order_update',
          title: `${buttonLabelByAction[action]} — ${orderLabel}`,
          body: `Customer ${cleanPhone} tapped "${buttonLabelByAction[action]}" on order ${orderLabel} (${order.currency || ''} ${order.total_price || ''}).`,
          variables: { customer_phone: cleanPhone, order_number: String(orderLabel) },
          leadId: order.lead_id || null,
          idempotencyKey: `order-${action}:${shopifyOrderId}`,
        }).catch(e => console.error('[webhook] order-confirmation staff alert failed:', (e as Error).message));
      }

      // Find the active/canonical conversation for this customer
      let conversationId: string | null = null;
      const { data: conv } = await supabaseAdmin.from('conversations')
        .select('id, message_count')
        .eq('tenant_id', tenant.id)
        .in('sender_id', [cleanPhone, '+' + cleanPhone, msg.fromPhone])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (conv?.id) {
        conversationId = conv.id;
      }

      // Log the customer's inbound button click into Live Chat
      if (conversationId) {
        await supabaseAdmin.from('messages').insert({
          tenant_id: tenant.id,
          conversation_id: conversationId,
          direction: 'inbound',
          content: buttonLabelByAction[action],
          message_type: 'button',
          channel: 'whatsapp',
          status: 'delivered',
          wa_message_id: msg.messageId || null,
          metadata: {
            selected_button_id: buttonId,
            selected_button_text: buttonLabelByAction[action],
            reply_to_wa_message_id: msg.contextMessageId || null,
          },
        });
      }

      let ackResult: { messageId?: string } | null = null;
      if (decryptedAccessToken && tenant.wa_phone_number_id) {
        try {
          ackResult = await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id, cleanPhone, ackTextByAction[action]);
        } catch (e) {
          console.error('[webhook] order-confirmation ack send failed:', (e as Error).message);
        }
      }

      // Log the bot's outbound confirmation reply into Live Chat
      if (conversationId && ackTextByAction[action]) {
        await supabaseAdmin.from('messages').insert({
          tenant_id: tenant.id,
          conversation_id: conversationId,
          direction: 'outbound',
          content: ackTextByAction[action],
          message_type: 'text',
          channel: 'whatsapp',
          status: ackResult?.messageId ? 'sent' : 'failed',
          wa_message_id: ackResult?.messageId || null,
          ai_generated: false,
        });

        await supabaseAdmin.from('conversations').update({
          is_active: true,
          last_message_at: new Date().toISOString(),
          last_inbound_at: new Date().toISOString(),
          last_outbound_at: new Date().toISOString(),
          last_message_preview: ackTextByAction[action].slice(0, 150),
          last_message_type: 'text',
          message_count: (conv?.message_count ?? 0) + 2,
        }).eq('id', conversationId);
      }
      return;
    }
  }

  let lead: Record<string, any> | null = null;

  const isFromAd = isCtwaReferral(msg.referral);
  const leadSource = isFromAd ? 'meta_ctwa' : 'whatsapp';

  // Leads are stored with a "+" prefix in the DB (e.g. "+918233451667") but Meta
  // delivers the sender phone without "+" (e.g. "918233451667"). Search both formats
  // so we never miss an existing lead regardless of how it was originally created.
  const leadPhone = '+' + cleanPhone; // canonical form for lead storage
  // Fetch lead + ALL conversations for this contact in parallel (independent queries).
  // IMPORTANT: conversation lookup checks BOTH "+91..." and "91..." formats to prevent
  // duplicates when the same phone was stored in different formats on different events.
  //
  // P0 ROOT-CAUSE FIX (orphaned conversations / "messages missing in dashboard"):
  // We DO NOT filter on is_active here. The nightly cron (processStaleConversations)
  // flips every conversation idle >24h to is_active=false. The previous lookup required
  // is_active=true, so the FIRST message after a quiet day found nothing → a brand-new
  // empty conversation was created and the message was saved there, ORPHANED from the
  // contact's real history (which stayed on the now-inactive canonical thread). The
  // dashboard, viewing the canonical thread, never saw the new message.
  //
  // Now: find every thread for the contact, pick the oldest as canonical (matching the
  // dedup migration's "oldest wins" invariant), and ALWAYS reuse + reactivate it.
  const [{ data: existingLead }, { data: existingConvs }] = await Promise.all([
    supabaseAdmin.from('leads').select('*').eq('tenant_id', tenant.id).in('phone', [leadPhone, cleanPhone]).order('created_at', { ascending: false }).limit(1).maybeSingle(),
    supabaseAdmin.from('conversations').select('*').eq('tenant_id', tenant.id).in('sender_id', [cleanPhone, leadPhone, msg.fromPhone]).order('created_at', { ascending: true }),
  ]);

  const SESSION_EXPIRY_MS = 24 * 60 * 60 * 1000;
  let sessionExpired = false;
  // Canonical = oldest thread for this contact (carries the merged history). One
  // contact = one conversation thread forever (exactly like WhatsApp / Intercom).
  const canonicalConv: Record<string, any> | null =
    existingConvs && existingConvs.length > 0 ? existingConvs[0] : null;

  if (canonicalConv) {
    // Session-expiry flag only controls welcome re-send logic; it NO LONGER spawns a
    // new conversation. The 24h WhatsApp window is enforced at send time, not here.
    if (canonicalConv.last_message_at) {
      const idleMs = Date.now() - new Date(canonicalConv.last_message_at as string).getTime();
      if (idleMs > SESSION_EXPIRY_MS) sessionExpired = true;
    }

    // Consolidate any stray duplicate threads for this contact into the canonical one
    // BEFORE we (re)activate it — this keeps the unique partial index
    // (tenant_id, sender_id) WHERE is_active=true satisfied and guarantees the canonical
    // thread owns every message.
    const dupeIds = (existingConvs ?? [])
      .filter((c: Record<string, any>) => c.id !== canonicalConv.id)
      .map((c: Record<string, any>) => c.id);
    if (dupeIds.length > 0) {
      // Reassign any messages off the duplicates FIRST so none are orphaned, then
      // deactivate the duplicates (preserve audit trail — never delete).
      await supabaseAdmin.from('messages').update({ conversation_id: canonicalConv.id }).in('conversation_id', dupeIds);
      await supabaseAdmin.from('conversations').update({ is_active: false }).in('id', dupeIds);
    }

    // Reactivate the canonical thread if the cron (or a prior session expiry) put it to
    // sleep. Awaited: a dropped write would leave new inbound messages orphaned again.
    if (!canonicalConv.is_active) {
      await supabaseAdmin.from('conversations').update({ is_active: true }).eq('id', canonicalConv.id);
      canonicalConv.is_active = true;
      console.log(`⏰ Reactivated canonical conversation ${canonicalConv.id} for ${cleanPhone}${sessionExpired ? ' (session was expired)' : ''}`);
    }

    // A staff/manager number reaching here means the message fell through the alert
    // intercept above (real chat, not a control reply). If this thread was previously
    // tagged by resolveOrCreateConversation as portal-only, clear the placeholder so
    // the inbox shows it like any other conversation (falls back to phone number,
    // same as a brand-new thread) instead of permanently reading "Staff (Portal)".
    if (canonicalConv.sender_name === 'Staff (Portal)' || canonicalConv.sender_name === 'Manager (Portal)') {
      canonicalConv.sender_name = null;
      supabaseAdmin.from('conversations').update({ sender_name: null }).eq('id', canonicalConv.id)
        .then(() => {}, () => {});
    }
  }
  // Always use the canonical conversation — NEVER null it out.
  const activeExistingConv = canonicalConv;

  const adNote = isFromAd && msg.referral
    ? `Meta Ad — "${msg.referral.headline || ''}"${msg.referral.body ? ` — ${msg.referral.body.replace(/\s+/g, ' ').trim().slice(0, 250)}` : ''} | Ad ID: ${msg.referral.source_id || ''}`
    : undefined;

  if (existingLead) {
    lead = existingLead;
    const updateData: Record<string, any> = { last_message_at: new Date().toISOString() };
    if (isFromAd && !existingLead.source_detail) updateData.source_detail = leadSource;
    if (adNote) {
      updateData.notes = adNote;
      existingLead.notes = adNote;
    }
    // NOTE: We deliberately do NOT backfill leads.name from the WhatsApp profile
    // name (msg.contactName). Profile names are unreliable — emojis, nicknames,
    // or plain wrong — and were causing the bot to address customers by the wrong
    // name. leads.name is now reserved for a name the customer explicitly gives
    // us in chat (captured after the AI extracts it, further below).
    // Awaited — fire-and-forget dies on serverless freeze, leaving CRM timestamps stale
    await supabaseAdmin.from('leads').update(updateData).eq('id', existingLead.id);
    // Cancel any pending follow-ups — they will be re-scheduled below (either in
    // the scripted-reply block or Step 18) with a fresh timer from THIS message.
    // This means the 30-min clock resets with every message the lead sends, so
    // if they go silent mid-conversation they still get a follow-up.
    cancelLeadFollowUps(existingLead.id).catch(() => {});
    cancelLeadAutomations(existingLead.id).catch(() => {});
  } else {
    // New lead — round-robin assignment + campaign tracking in parallel (~100ms savings)
    let assignedTo: string | null = null;
    let assignedMember: { id: string; email?: string; full_name?: string } | null = null;
    let campaignId: string | null = null;
    let campaignName: string | undefined;

    const [teamMembersResult, campaignsResult] = await Promise.all([
      (async () => {
        try {
          return await supabaseAdmin
            .from('users')
            .select('id, is_sales_agent, email, full_name')
            .eq('tenant_id', tenant.id)
            .order('created_at', { ascending: true });
        } catch (e) {
          console.warn('⚠️ Assignment query failed:', e);
          return { data: null };
        }
      })(),
      (async () => {
        try {
          return await supabaseAdmin
            .from('lead_campaigns')
            .select('id, name, ref_code, meta_ad_id')
            .eq('tenant_id', tenant.id)
            .eq('is_active', true);
        } catch {
          return { data: null }; // lead_campaigns may not exist yet — safe to skip
        }
      })(),
    ]);

    // Process team assignment
    try {
      const teamMembers = teamMembersResult.data as Array<{ id: string; is_sales_agent?: boolean; email?: string; full_name?: string }> | null;
      if (teamMembers && teamMembers.length > 0) {
        const defaultAssigneeId = (tenant as any).default_lead_assignee_id;
        const defaultMember = defaultAssigneeId ? teamMembers.find(m => m.id === defaultAssigneeId) : null;

        if (defaultMember) {
          assignedMember = defaultMember;
          assignedTo = defaultMember.id;
          console.log(`👤 Assigned lead to default assignee: ${assignedMember.full_name || assignedMember.email}`);
        } else {
          const salesPool = teamMembers.filter((m) => m.is_sales_agent);
          const pool = salesPool.length > 0 ? salesPool : teamMembers;
          const counter = (tenant.lead_assignment_counter as number) ?? 0;
          const idx = counter % pool.length;
          assignedMember = pool[idx];
          assignedTo = pool[idx].id;
          // Awaited: if the counter write dies, round-robin sticks on one agent
          await supabaseAdmin
            .from('tenants')
            .update({ lead_assignment_counter: counter + 1 })
            .eq('id', tenant.id);
        }
      }
    } catch (e) {
      console.warn('⚠️ Assignment failed:', e);
    }

    // Process campaign tracking
    try {
      const campaigns = campaignsResult.data as Array<{ id: string; name: string; ref_code?: string; meta_ad_id?: string }> | null;
      const text = (msg.text || '').toLowerCase();
      let hit: { id: string; name: string } | undefined;
      if (text && campaigns) {
        hit = campaigns.find((c) => {
          if (!c.ref_code) return false;
          const esc = c.ref_code.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return new RegExp(`\\b${esc}\\b`).test(text);
        });
      }
      const adId = isFromAd ? msg.referral?.source_id : undefined;
      if (!hit && adId && campaigns) {
        hit = campaigns.find((c) => !!c.meta_ad_id && c.meta_ad_id === adId);
      }
      if (hit) { campaignId = hit.id; campaignName = hit.name; }
    } catch {
      // skip silently
    }

    // INSERT with ON CONFLICT DO NOTHING so a concurrent race still resolves safely
    const { data: newLead } = await supabaseAdmin
      .from('leads')
      .upsert(
        {
          tenant_id: tenant.id,
          phone: leadPhone, // always store with + prefix for consistency
          channel: 'whatsapp',
          lead_status: 'new',
          lead_score: 0,
          source_detail: leadSource,
          first_message_at: new Date().toISOString(),
          last_message_at: new Date().toISOString(),
          // Intentionally NOT seeding `name` from the WhatsApp profile name —
          // see the note in the existing-lead branch above. Name is captured
          // only when the customer states it in chat.
          ...(assignedTo && { assigned_to: assignedTo }),
          ...(campaignId && { campaign_id: campaignId }),
          ...(isFromAd && msg.referral && {
            notes: adNote,
            ...(msg.referral.ctwa_clid && { ctwa_clid: msg.referral.ctwa_clid }),
          }),
        },
        { onConflict: 'tenant_id,phone', ignoreDuplicates: true }
      )
      .select()
      .single();

    lead = newLead;

    // ignoreDuplicates: true silently swallows ON CONFLICT rows and returns null.
    // This happens when the DB normalises the phone (e.g. adds "+") and the row
    // already exists under a slightly different format. Recover by re-fetching.
    if (!newLead) {
      const { data: retryLead } = await supabaseAdmin
        .from('leads').select('*')
        .eq('tenant_id', tenant.id)
        .in('phone', [leadPhone, cleanPhone])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (retryLead) {
        lead = retryLead;
        console.log(`🔄 Lead re-fetched after upsert conflict: ${retryLead.id} (phone ${retryLead.phone})`);
      }
    }

    if (newLead) {
      fireIntegrations({
        type: 'new_lead',
        tenantId: tenant.id,
        lead: {
          name: sanitizeName(newLead.name) || '',
          phone: cleanPhone,
          email: newLead.email || '',
          lead_status: 'new',
          source: leadSource,
        },
      }).catch(e => console.error('Integration runner (new_lead):', e.message));

      triggerAutomations({
        tenantId: tenant.id, event: 'new_lead', leadId: newLead.id,
        phone: cleanPhone,
        variables: { customer_name: greetingName(newLead.name), business_name: tenant.business_name || '' },
      }).catch(e => console.error('Automations (new_lead):', e.message));

      // Google Sheets sync for this new lead is handled by the DB trigger →
      // google_sheets_sync_queue → GoogleSheetsWorkerService pipeline (see
      // the drain call above), not a direct write here — that keeps a single
      // mapping-aware writer instead of two code paths racing on the same row.

      if (isFromAd) {
        triggerCapiEvent('Lead', { tenantId: tenant.id, leadId: newLead.id })
          .catch(e => console.error('⚠️ CAPI trigger failed (CTWA lead):', e.message));
      }

      if (isFromAd && assignedMember?.email) {
        const customTemplate = (tenant as any).lead_assigned_email_template;
        sendLeadAssignedEmail(
          assignedMember.email,
          sanitizeName(newLead.name) || cleanPhone,
          (tenant.business_name as string) || 'your business',
          'Meta Ad',
          customTemplate
        ).catch(() => {});
      }
    }
  }

  // ── CTWA Attribution: record lead in campaign_leads + attribution timeline ──
  // Must run after lead is resolved (existing or new).
  let ctwaContext = '';
  if (isFromAd && msg.referral) {
    ctwaContext = getCampaignContextForAI(msg.referral);
    processCtwaLead(
      tenant.id,
      cleanPhone,
      sanitizeName((lead as Record<string, any> | null)?.name),
      {
        source_type: msg.referral.source_type,
        source_id: msg.referral.source_id,
        headline: msg.referral.headline,
        body: msg.referral.body,
        ctwa_clid: msg.referral.ctwa_clid,
        source_url: msg.referral.source_url,
      }
    ).then(() => {
      console.log(`🎯 CTWA lead attributed for ${cleanPhone}, campaign source: ${msg.referral!.source_id}`);
    }).catch(ctwaErr => {
      console.warn('⚠️ CTWA attribution failed (non-fatal):', ctwaErr);
    });
  }

  // 5. Resolve/Create Conversation (initial fetch was done in parallel above)
  let conversation: Record<string, any> | null = null;

  if (activeExistingConv) {
    conversation = activeExistingConv;
    const convUpdate: Record<string, any> = { last_message_at: new Date().toISOString(), is_active: true };
    // sender_name is no longer seeded from the WhatsApp profile name — it's
    // populated only once the customer tells us their name in chat (see the
    // self-provided-name capture below). This keeps the staff UI from showing
    // emoji/nickname profile names.
    await supabaseAdmin
      .from('conversations')
      .update(convUpdate)
      .eq('id', activeExistingConv.id);
  } else {
    // No existing conversation found for this contact — create one.
    // Use ON CONFLICT to handle the race condition where two concurrent webhooks
    // from the same contact both try to create a new conversation simultaneously.
    const { data: newConv, error: convInsertErr } = await supabaseAdmin
      .from('conversations')
      .insert({
        tenant_id: tenant.id,
        lead_id: lead?.id || null,
        channel: 'whatsapp',
        sender_id: cleanPhone,
        // sender_name intentionally left null — populated only when the customer
        // provides their name in chat (not from the WhatsApp profile name).
        sender_name: null,
        current_step: 'greeting',
        is_active: true,
        bot_paused: false,
        escalated: false,
        ai_model_used: 'gemini-2.5-flash',
        ai_tokens_used: 0,
        message_count: 0,
        last_message_at: new Date().toISOString(),
        context: {},
      })
      .select()
      .single();

    if (convInsertErr) {
      // Unique constraint violation (23505) or other error — fetch the canonical row.
      // This handles the race-condition where a parallel webhook created it first.
      const { data: reFetched } = await supabaseAdmin
        .from('conversations')
        .select('*')
        .eq('tenant_id', tenant.id)
        .in('sender_id', [cleanPhone, leadPhone])
        .eq('is_active', true)
        .order('last_message_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      conversation = reFetched;
    } else {
      conversation = newConv;

      // Safety net: if parallel inserts somehow created two active conversations
      // (before the unique partial index is applied), consolidate them.
      // Unlike the old code, we REASSIGN messages before deactivating duplicates.
      const { data: allActive } = await supabaseAdmin
        .from('conversations')
        .select('id, created_at')
        .eq('tenant_id', tenant.id)
        .in('sender_id', [cleanPhone, leadPhone])
        .eq('is_active', true)
        .order('created_at', { ascending: true });

      if (allActive && allActive.length > 1) {
        const keepId = allActive[0].id; // oldest conversation wins
        const dupeIds = allActive.slice(1).map(c => c.id);
        // Reassign messages BEFORE deactivating to prevent orphaned messages
        await supabaseAdmin.from('messages').update({ conversation_id: keepId }).in('conversation_id', dupeIds);
        // Deactivate duplicates (not delete — preserves audit trail)
        await supabaseAdmin.from('conversations').update({ is_active: false }).in('id', dupeIds);
        if (newConv && newConv.id !== keepId) {
          const { data: canonical } = await supabaseAdmin
            .from('conversations')
            .select('*')
            .eq('id', keepId)
            .single();
          conversation = canonical;
        }
        console.log(`🔧 Consolidated ${dupeIds.length} duplicate conversation(s) for ${cleanPhone} → kept ${keepId}`);
      }
    }
  }

  if (!conversation) {
    console.error('❌ Meta Webhook: failed to resolve conversation');
    return;
  }

  // Self-heal: if conversation.lead_id is null but we now have a lead (can happen
  // when leads were previously unlinked due to the source_detail column bug), patch it.
  if (lead && !conversation.lead_id) {
    supabaseAdmin.from('conversations').update({ lead_id: lead.id }).eq('id', conversation.id).then(
      () => { conversation!.lead_id = lead!.id; },
      () => {},
    );
  }

  perf('lead+conv_resolved');

  // 6. Broadcast reply tracking (non-blocking)
  try {
    const redis = getRedisClient();
    if (redis) {
      const broadcastKey = `broadcast:phone:${tenant.id}:${cleanPhone}`;
      const campaignId = await redis.get(broadcastKey);
      if (campaignId) {
        await redis.del(broadcastKey);
        const { data: campaign } = await supabaseAdmin
          .from('broadcast_campaigns')
          .select('replied_count')
          .eq('id', campaignId)
          .single();
        if (campaign) {
          await supabaseAdmin
            .from('broadcast_campaigns')
            .update({ replied_count: ((campaign.replied_count as number) || 0) + 1 })
            .eq('id', campaignId);
        }
      }
    }
  } catch {}

  // 7 + 8. ATOMIC DISTRIBUTED LOCK: Insert inbound message as the dedup gate.
  // The DB has a unique index on wa_message_id. If 3 concurrent webhook calls all
  // pass the soft-check above, only ONE can insert successfully.
  // The others get a unique_violation (code 23505) → return immediately.
  // This permanently eliminates triple/duplicate replies.
  const isMedia = ['image', 'video', 'audio', 'document', 'voice', 'sticker'].includes(msg.type);
  const inboundMetadata = (msg.type === 'interactive' || msg.type === 'button' || msg.contextMessageId)
    ? {
        ...(msg.buttonId ? { selected_button_id: msg.buttonId } : {}),
        ...(msg.contextMessageId ? { reply_to_wa_message_id: msg.contextMessageId } : {}),
      } : undefined;
  const inboundMsgPayload = {
    tenant_id: tenant.id,
    conversation_id: conversation.id,
    direction: 'inbound' as const,
    content,
    message_type: isMedia ? msg.type : (msg.type === 'interactive' || msg.type === 'button') ? 'interactive' : 'text',
    channel: 'whatsapp',
    sender_id: cleanPhone,
    status: 'delivered',
    ai_generated: false,
    wa_message_id: msg.messageId,
    ...(inboundMetadata && { metadata: inboundMetadata }),
    ...(msg.rawWebhook && { raw_webhook: msg.rawWebhook }),
    ...(isMedia && {
      media_url: resolvedMediaUrl || content || null,
      file_name: msg.mediaFilename || `${msg.type}_${msg.messageId}.${msg.mediaMimeType?.split('/')?.[1]?.split(';')?.[0] || 'bin'}`,
      mime_type: msg.mediaMimeType || (msg.type === 'image' ? 'image/jpeg' : msg.type === 'video' ? 'video/mp4' : msg.type === 'audio' || msg.type === 'voice' ? 'audio/ogg' : 'application/octet-stream'),
      media_caption: msg.mediaCaption || null,
    }),
  };

  const { error: insertErr } = await supabaseAdmin.from('messages').insert(inboundMsgPayload);

  if (insertErr) {
    // code 23505 = unique_violation — another concurrent request already processing this message
    if (insertErr.code === '23505' || insertErr.message?.includes('duplicate') || insertErr.message?.includes('unique')) {
      console.log(`⚡ Concurrent duplicate blocked at insert: ${msg.messageId}`);
      return;
    }
    console.error('❌ Message insert failed:', insertErr.message);
    return;
  }

  console.log(`✅ Inbound message saved: "${content.slice(0, 100)}" from ${cleanPhone}`);
  perf('msg_inserted');

  // Bump last_message_at so the inbox re-sorts. Awaited — `void` fire-and-forget
  // dies when the serverless function freezes, leaving the sidebar stale.
  // NOTE: message_count is NO LONGER incremented here. It is maintained by the
  // trg_sync_conv_message_count DB trigger (20260616_chat_realtime_and_count_trigger.sql)
  // so EVERY write path (AI replies, follow-ups, manual sends, reassignment) stays
  // accurate. Incrementing here too would double-count inbound messages.
  await supabaseAdmin
    .from('conversations')
    .update({ last_message_at: new Date().toISOString() })
    .eq('id', conversation.id);

  // ── Account paused (unpaid subscription) ──
  // Total silence: the inbound message/conversation above are persisted so the
  // client loses nothing, but no AI, automation, alert or reply runs for it.
  if (accountPaused) {
    console.log(`⏸️ Meta Webhook: ${tenant.business_name} is paused, message stored without reply`);
    return;
  }

  // ── Service-disabled kill switch ──
  // Owner-facing toggle for "shut this bot off but still tell people why",
  // as opposed to is_active=false which makes the tenant unresolvable and goes
  // fully silent. The inbound message/conversation above are already persisted
  // (so the dashboard still shows who's messaging), but everything past this
  // point — webhooks, opt-out handling, escalation, off-hours, AI — is skipped
  // in favor of one fixed reply, sent and logged the same way every time.
  if (tenant.service_disabled) {
    const disabledText = tenant.service_disabled_message?.trim() || 'This service is currently unavailable. Please check back later.';
    if (decryptedAccessToken && tenant.wa_phone_number_id) {
      await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id, cleanPhone, disabledText);
      await supabaseAdmin.from('messages').insert({
        tenant_id: tenant.id, conversation_id: conversation.id,
        direction: 'outbound', content: disabledText,
        message_type: 'text', channel: 'whatsapp',
        status: 'sent', ai_generated: false,
      });
    }
    return;
  }

  // ── Order-confirmation "Change Details" reply (customer) ────────────────
  // If this customer has a Shopify order awaiting corrected details (they
  // tapped "Change Details" earlier above), treat this message as that reply
  // rather than a normal chat turn — notify staff with the raw text, ack the
  // customer, and close out the pending state (which also stops the 1h
  // reminder cron — src/app/api/cron/shopify-order-confirmation-reminders —
  // from matching it, since it only targets 'change_requested').
  if (tenant.shopify_order_confirmation_enabled && !msg.buttonId) {
    const { data: pendingOrder } = await supabaseAdmin
      .from('shopify_orders')
      .select('id, shopify_id, order_number, lead_id')
      .eq('tenant_id', tenant.id)
      .eq('phone', cleanPhone)
      .eq('confirmation_status', 'change_requested')
      .order('confirmation_responded_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (pendingOrder) {
      await supabaseAdmin.from('shopify_orders')
        .update({ confirmation_status: 'details_received', change_details_reply: content })
        .eq('id', pendingOrder.id);

      const orderLabel = pendingOrder.order_number || `#${pendingOrder.shopify_id}`;
      const ackText = renderOrderConfirmationCopy(tenant, 'change_received', {
        customer_name: greetingName(lead?.name || null),
        order_id: String(orderLabel),
      });

      if (decryptedAccessToken && tenant.wa_phone_number_id) {
        try {
          const sendResult = await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id, cleanPhone, ackText);
          await supabaseAdmin.from('messages').insert({
            tenant_id: tenant.id, conversation_id: conversation.id,
            direction: 'outbound', content: ackText,
            message_type: 'text', channel: 'whatsapp',
            status: sendResult.messageId ? 'sent' : 'failed',
            ai_generated: false, wa_message_id: sendResult.messageId || null,
          });
        } catch (e) {
          console.error('[webhook] order-confirmation details-received ack failed:', (e as Error).message);
        }
      }

      sendBusinessEvent({
        tenantId: tenant.id,
        eventType: 'order_update',
        title: `Updated details received — ${orderLabel}`,
        body: `Customer ${cleanPhone} sent updated details for order ${orderLabel}:\n\n${content}`,
        variables: { customer_phone: cleanPhone, order_number: String(orderLabel) },
        leadId: pendingOrder.lead_id || lead?.id || null,
      }).catch(e => console.error('[webhook] order-confirmation details-received staff alert failed:', (e as Error).message));

      return;
    }
  }

  // 9. Fire Outbound Integration Webhook
  // SSRF guard: only fire to public HTTPS hosts. Blocks cloud-metadata,
  // loopback, and private-range targets a tenant could set in Settings.
  const outboundUrl = tenant.outbound_webhook_url;
  if (outboundUrl && !isSafeWebhookUrl(outboundUrl)) {
    console.warn('🚫 Outbound webhook blocked by SSRF guard:', outboundUrl);
  } else if (outboundUrl) {
    fetch(outboundUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'inbound_message',
        tenant_id: tenant.id,
        phone: cleanPhone,
        message: content,
        conversation_id: conversation.id,
        timestamp: new Date().toISOString(),
      }),
    }).catch(e => console.error('Outbound webhook error:', e.message));
  }

  // 9.5. Opt-out / opt-in detection — check BEFORE AI runs
  // Handles STOP (opt-out) and START (opt-in) keywords per WhatsApp policy.
  const msgLower = msg.text?.toLowerCase().trim() || '';
  // ONLY true WhatsApp compliance keywords. Conversational words ('yes', 'cancel',
  // 'end', 'quit', 'join') were hijacking normal replies — e.g. answering "Yes" to
  // "Want a walkthrough?" was treated as a resubscribe command and the AI never ran;
  // a customer saying "cancel" (a booking) was being unsubscribed.
  const STOP_KEYWORDS  = ['stop', 'unsubscribe', 'opt out', 'optout', 'remove me', 'band karo', 'rokdo', 'nahi chahiye', 'hatao', 'ruk jao'];
  const START_KEYWORDS = ['start', 'subscribe', 'opt in', 'optin', 'resume', 'shuru karo', 'chalu karo'];

  if (STOP_KEYWORDS.some(k => msgLower === k)) {
    // Upsert into optouts table — sets is_active=true
    await supabaseAdmin.from('broadcast_optouts').upsert(
      { tenant_id: tenant.id, phone: cleanPhone, source: 'stop_keyword', opted_out_at: new Date().toISOString(), is_active: true },
      { onConflict: 'tenant_id,phone' }
    );
    // Also tag the lead for backwards compat with audience engine tag filter
    if (lead?.id) {
      const currentTags = (lead.tags as string[]) || [];
      if (!currentTags.includes('opt-out')) {
        await supabaseAdmin.from('leads').update({ tags: [...currentTags, 'opt-out'] }).eq('id', lead.id);
      }
    }
    // Send STOP confirmation (required by WhatsApp policy)
    if (decryptedAccessToken && tenant.wa_phone_number_id) {
      const stopMsg = `You've been unsubscribed from ${tenant.business_name || 'our'} messages. Reply START to resubscribe.`;
      await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id as string, cleanPhone, stopMsg).catch(() => {});
    }
    console.log(`🚫 Opt-out recorded for ${cleanPhone} (tenant ${tenant.id})`);
    return;
  }

  if (START_KEYWORDS.some(k => msgLower === k)) {
    // Mark as opted back in
    await supabaseAdmin.from('broadcast_optouts')
      .update({ is_active: false, opted_back_in_at: new Date().toISOString() })
      .eq('tenant_id', tenant.id).eq('phone', cleanPhone);
    // Remove opt-out tag from lead
    if (lead?.id) {
      const currentTags = (lead.tags as string[]) || [];
      await supabaseAdmin.from('leads')
        .update({ tags: currentTags.filter(t => !['opt-out', 'optout', 'unsubscribe', 'stop'].includes(t.toLowerCase())) })
        .eq('id', lead.id);
    }
    if (decryptedAccessToken && tenant.wa_phone_number_id) {
      const startMsg = `Welcome back! You're now subscribed to messages from ${tenant.business_name || 'us'}. 😊`;
      await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id as string, cleanPhone, startMsg).catch(() => {});
    }
    console.log(`✅ Opt-in restored for ${cleanPhone} (tenant ${tenant.id})`);
    return;
  }

  // 10. Pause / Escalated checks
  // Stickers carry no actionable text — store + skip AI silently (no reply needed).
  if (msg.type === 'sticker') {
    console.log(`⏭️ Meta: skipping AI for sticker from ${cleanPhone}`);
    return;
  }

  // Unsupported = Meta couldn't deliver the message's contents to us. The customer
  // DID send something we can't read, so we must NOT silently ignore them (that was
  // the "messages being lost" bug). We: (1) log + alert with Meta's real reason so
  // the cause is diagnosable, (2) flag the chat for a human, and (3) auto-reply ONCE
  // per conversation so the customer isn't ghosted while staying un-spammed on repeats.
  if (msg.type === 'unsupported') {
    const reason = msg.errorReason || 'unknown';
    console.warn(`⚠️ Meta: unsupported message from ${cleanPhone} (code=${msg.errorCode ?? 'n/a'}): ${reason}`);

    notifyAdmin({
      dedupeKey: `unsupported:${tenant.id}:${cleanPhone}`,
      subject: `Unreadable WhatsApp message — ${tenant.business_name}`,
      summary: `WhatsApp delivered an "unsupported" message from ${cleanPhone} that we could not read. Meta code=${msg.errorCode ?? 'n/a'}: ${reason}`,
      context: { tenantId: tenant.id, from: cleanPhone, wamid: msg.messageId, errorCode: msg.errorCode, errorReason: reason },
    }).catch(() => {});

    // Flag for a human so the chat surfaces in the inbox (don't clobber an existing
    // escalation or a hard human-takeover).
    if (!conversation.escalated && !conversation.bot_paused) {
      await supabaseAdmin
        .from('conversations')
        .update({ escalated: true, escalated_at: new Date().toISOString(), escalation_reason: 'unreadable_message' })
        .eq('id', conversation.id);
    }

    // Auto-reply at most once per 6h (Redis SET NX; DB fallback checks for a recent
    // non-AI outbound so a Redis outage can't turn this into a reply storm).
    const noticeLock = await acquireOnceNotice(`unreadable:${conversation.id}`);
    let alreadyNotified = noticeLock === 'already_sent';
    if (noticeLock === 'use_db_fallback') {
      const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
      const { data: recent } = await supabaseAdmin
        .from('messages')
        .select('id')
        .eq('conversation_id', conversation.id)
        .eq('direction', 'outbound')
        .eq('ai_generated', false)
        .gte('created_at', sixHoursAgo)
        .limit(1)
        .maybeSingle();
      alreadyNotified = !!recent;
    }

    if (!alreadyNotified && decryptedAccessToken && tenant.wa_phone_number_id) {
      const fallbackMsg =
        "Sorry, I couldn't read your last message 🙏 Could you please resend it as plain text? One of our team members will assist you shortly.";
      await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id as string, cleanPhone, fallbackMsg).catch(() => {});
      await supabaseAdmin.from('messages').insert({
        tenant_id: tenant.id, conversation_id: conversation.id,
        direction: 'outbound', content: fallbackMsg,
        message_type: 'text', channel: 'whatsapp',
        status: 'sent', ai_generated: false,
      });
      console.log(`📨 Sent unreadable-message fallback to ${cleanPhone} and escalated for human`);
    }
    return;
  }



  // A message Meta re-delivered long after it was sent (e.g. after an outage) is
  // already saved above for staff to see; an AI answer hours later would be
  // confusing, so stop here.
  if (delayed) {
    console.log(`⏱️ Meta: delayed message ${msg.messageId} saved to conversation ${conversation.id}, skipping AI`);
    return;
  }

  // bot_paused = hard stop (human agent has taken over — never override),
  // except when the tenant has opted into auto-resume via
  // tenants.bot_paused_auto_resume_hours (migration 20260824). See
  // shouldAutoResumeBotPause() for the activity-signal rationale.
  if (conversation.bot_paused) {
    if (shouldAutoResumeBotPause({
      autoResumeHours: (tenant as any).bot_paused_auto_resume_hours as number | null | undefined,
      lastOutboundAt: conversation.last_outbound_at as string | null | undefined,
      createdAt: conversation.created_at as string | null | undefined,
    })) {
      const lastOutRef = (conversation.last_outbound_at ?? conversation.created_at) as string | null;
      const ageHours = lastOutRef
        ? Math.round((Date.now() - new Date(lastOutRef).getTime()) / 3_600_000)
        : null;
      console.log(`🔄 Meta: auto-resuming bot_paused conversation ${conversation.id} (last outbound ${ageHours ?? '?'}h ago ≥ ${(tenant as any).bot_paused_auto_resume_hours}h threshold)`);
      await supabaseAdmin
        .from('conversations')
        .update({ bot_paused: false, escalated: false, escalation_reason: null, escalated_at: null })
        .eq('id', conversation.id);
      conversation.bot_paused = false;
      conversation.escalated = false;
      // Fall through to normal AI processing.
    } else {
      console.log(`🔇 Meta: bot paused (human takeover) for conversation ${conversation.id}, skipping AI`);
      return;
    }
  }

  // escalated = soft state — resolve via booking completion OR timeout, else pause bot
  if (conversation.escalated) {
    const ctx = (conversation.context as Record<string, any>) || {};
    if (ctx.booking_saved) {
      // Booking completed — auto-clear so bot handles follow-up
      console.log(`🔄 Auto-clearing escalation for conversation ${conversation.id} (booking already saved)`);
      await supabaseAdmin
        .from('conversations')
        .update({ escalated: false, escalation_reason: null })
        .eq('id', conversation.id);
      conversation.escalated = false;
      // H1: auto-resolve must fire escalation_resolved automations too, not just
      // the manual dashboard "resolve" button.
      triggerAutomations({
        tenantId: tenant.id, event: 'escalation_resolved', leadId: lead?.id,
        conversationId: conversation.id, phone: cleanPhone,
        variables: { customer_name: greetingName(lead?.name), business_name: tenant.business_name || '' },
      }).catch(e => console.error('Automations (escalation_resolved):', e.message));
    } else if (conversation.escalated_at) {
      // Real-time timeout check — don't wait for the daily cron
      const timeoutMs = (tenant.escalation_timeout_mins || 30) * 60 * 1000;
      const escalatedAt = new Date(conversation.escalated_at).getTime();
      if (Date.now() - escalatedAt >= timeoutMs) {
        console.log(`⏱️ Escalation timed out for conversation ${conversation.id} — resuming bot`);
        await supabaseAdmin
          .from('conversations')
          .update({ escalated: false, escalation_reason: null })
          .eq('id', conversation.id);
        conversation.escalated = false;
        // H1: timeout auto-resolve also fires escalation_resolved automations.
        triggerAutomations({
          tenantId: tenant.id, event: 'escalation_resolved', leadId: lead?.id,
          conversationId: conversation.id, phone: cleanPhone,
          variables: { customer_name: greetingName(lead?.name), business_name: tenant.business_name || '' },
        }).catch(e => console.error('Automations (escalation_resolved):', e.message));
      } else {
        // Still within timeout window — bot paused, human should handle.
        // Send a brief "hold on" acknowledgment so the customer isn't left in silence.
        // Rate-limited to one per 5 minutes per conversation via Redis.
        console.log(`🔇 Meta: conversation ${conversation.id} escalated (${Math.round((Date.now() - escalatedAt) / 60000)}/${tenant.escalation_timeout_mins || 30} mins), skipping AI`);
        if (decryptedAccessToken && tenant.wa_phone_number_id) {
          const redis = getRedisClient();
          let shouldAck = true;
          if (redis) {
            try {
              const claimed = await redis.set(`esc-ack:${conversation.id}`, '1', 'EX', 300, 'NX');
              if (!claimed) shouldAck = false;
            } catch {}
          }
          if (shouldAck) {
            const staffLabel = tenant.staff_name || 'our team';
            sendTextMessage(
              decryptedAccessToken,
              tenant.wa_phone_number_id as string,
              cleanPhone,
              `${staffLabel} has been notified and will get back to you shortly. Please hold on! 🙏`
            ).catch(() => {});
          }
        }
        return;
      }
    } else {
      // No escalated_at timestamp — treat as timed out (data issue)
      console.log(`🔇 Meta: conversation ${conversation.id} escalated (no timestamp), skipping AI`);
      return;
    }
  }


  // 10.5. Business hours — compute ONCE, reused by both the off-hours guard and the AI prompt.
  // Hoisted outside the try-catch so both sections share the same computed values.
  let isBusinessOpen: boolean | undefined;
  let businessCurrentTimeIST: string | undefined;
  let businessHoursStr: string | undefined;

  try {
    const workingHours = tenant.working_hours as Record<string, string> | null;
    if (workingHours) {
      const nowUTC  = new Date();
      const nowIST  = new Date(nowUTC.getTime() + 5.5 * 60 * 60 * 1000);
      const dayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
      const todayKey = dayKeys[nowIST.getUTCDay()];
      const currentMins = nowIST.getUTCHours() * 60 + nowIST.getUTCMinutes();

      for (const [key, val] of Object.entries(workingHours)) {
        const keys = key.toLowerCase().split('-');
        if (keys.includes(todayKey) ||
            (keys.length === 2 &&
              dayKeys.indexOf(keys[0]) <= dayKeys.indexOf(todayKey) &&
              dayKeys.indexOf(todayKey) <= dayKeys.indexOf(keys[1]))) {
          businessHoursStr = val as string;
          break;
        }
      }

      if (businessHoursStr) {
        const [openStr, closeStr] = businessHoursStr.split('-');
        const toMins = (t: string) => { const [h, m] = t.trim().split(':').map(Number); return h * 60 + (m || 0); };
        isBusinessOpen = currentMins >= toMins(openStr) && currentMins < toMins(closeStr);
        businessCurrentTimeIST = `${String(nowIST.getUTCHours()).padStart(2, '0')}:${String(nowIST.getUTCMinutes()).padStart(2, '0')}`;
      }
    }
  } catch (offHoursErr) {
    console.warn('⚠️ Business hours check failed (non-fatal):', offHoursErr);
  }

  // ── Daily report early check ────────────────────────────────────────────────
  // Owner/manager-only, deterministic (no Gemini call) — see src/lib/reports/dailyReport.ts
  // for why this bypasses the AI reply pipeline entirely. Runs before scripted
  // replies so a tenant's own "report"-adjacent scripted keyword never shadows it.
  if (isOwnStaffNumber && tenant.shopify_store_url && msg.text && isDailyReportRequest(msg.text)) {
    console.log(`📊 Daily report requested by staff/manager for tenant ${tenant.id}`);
    try {
      const reportData = await generateDailyReport(tenant.id, { dayOffset: requestedReportDayOffset(msg.text) });
      const reportText = formatDailyReportMessage(reportData, tenant.business_name || 'Your Store');
      if (decryptedAccessToken && tenant.wa_phone_number_id) {
        const result = await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id as string, cleanPhone, reportText)
          .catch((e: Error) => { console.error('❌ Daily report send failed:', e.message); return null; });
        await supabaseAdmin.from('messages').insert({
          tenant_id: tenant.id, conversation_id: conversation.id,
          direction: 'outbound',
          content: reportText,
          message_type: 'text',
          channel: 'whatsapp', status: result ? 'sent' : 'failed',
          ai_generated: false, wa_message_id: result?.messageId ?? null,
        }).then(({ error: e }) => { if (e) console.error('❌ Daily report message DB insert failed:', e.message); });
      }
    } catch (reportErr) {
      console.error('❌ Daily report generation failed:', (reportErr as Error).message);
    }
    return;
  }

  // ── Scripted Replies early check ────────────────────────────────────────────
  // Must run BEFORE the off-hours guard so scripted replies (e.g. welcome image
  // on "hi") always fire even when the business is closed. Longest-keyword-match
  // wins so more specific keywords beat broad single words.
  //
  // Skipped entirely while a flow is mid-execution — see hasActiveFlow().
  if (msg.text && !hasActiveFlow(conversation?.context as Record<string, unknown> | undefined)) {
    let earlyScriptedRows: any[] | null = null;
    let { data: initialRows, error: srErr } = await supabaseAdmin
      .from('scripted_replies')
      .select('keywords, reply, media_url, media_urls')
      .eq('tenant_id', tenant.id)
      .eq('is_active', true);

    earlyScriptedRows = initialRows;

    if (srErr && /column|does not exist/i.test(srErr.message || '')) {
      const { data: fallbackRows } = await supabaseAdmin
        .from('scripted_replies')
        .select('keywords, reply, media_url')
        .eq('tenant_id', tenant.id)
        .eq('is_active', true);
      earlyScriptedRows = fallbackRows;
    }

    if (earlyScriptedRows && earlyScriptedRows.length > 0) {
      type ESRow = { keywords: string[]; reply: string; media_url?: string | null; media_urls?: string[] | null };
      const matchedEarly = pickScriptedReply(earlyScriptedRows as ESRow[], msg.text);
      if (matchedEarly) {
        console.log(`⚡ Scripted reply (early) matched for tenant ${tenant.id}: "${matchedEarly.keywords.join(', ')}"`);
        if (decryptedAccessToken && tenant.wa_phone_number_id) {
          const mediaUrls = matchedEarly.media_urls && matchedEarly.media_urls.length > 0
            ? matchedEarly.media_urls
            : (matchedEarly.media_url ? [matchedEarly.media_url] : []);

          if (mediaUrls.length > 1) {
            if (matchedEarly.reply) {
              const textResult = await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id as string, cleanPhone, matchedEarly.reply)
                .catch((e: Error) => { console.error('❌ Scripted reply text send failed:', e.message); return null; });
              
              await supabaseAdmin.from('messages').insert({
                tenant_id: tenant.id, conversation_id: conversation.id,
                direction: 'outbound',
                content: matchedEarly.reply,
                message_type: 'text',
                channel: 'whatsapp', status: textResult ? 'sent' : 'failed',
                ai_generated: false, wa_message_id: textResult?.messageId ?? null,
              }).then(({ error: e }) => { if (e) console.error('❌ Scripted reply text message DB insert failed:', e.message); });
            }

            for (const url of mediaUrls) {
              const mType = mediaTypeFromUrl(url);
              const signedUrl = await toSignedMediaUrl(url, tenant.id);
              if (!signedUrl) console.error(`❌ Scripted reply ${mType} media is not readable by this tenant — not sent`);
              const mediaResult = signedUrl
                ? await sendMediaMessage(decryptedAccessToken, tenant.wa_phone_number_id as string, cleanPhone, mType, signedUrl)
                    .catch((e: Error) => { console.error(`❌ Scripted reply sequential ${mType} send failed:`, e.message); return null; })
                : null;

              await supabaseAdmin.from('messages').insert({
                tenant_id: tenant.id, conversation_id: conversation.id,
                direction: 'outbound',
                content: url,
                message_type: mType,
                channel: 'whatsapp', status: mediaResult ? 'sent' : 'failed',
                ai_generated: false, wa_message_id: mediaResult?.messageId ?? null,
                media_url: url,
              }).then(({ error: e }) => { if (e) console.error(`❌ Scripted reply sequential ${mType} DB insert failed:`, e.message); });
            }
          } else {
            const srMediaType = mediaUrls[0] ? mediaTypeFromUrl(mediaUrls[0]) : null;
            const srMediaUrl = mediaUrls[0] ? await toSignedMediaUrl(mediaUrls[0], tenant.id) : null;
            const sendResult = srMediaUrl
              ? await sendMediaMessage(decryptedAccessToken, tenant.wa_phone_number_id as string, cleanPhone, srMediaType!, srMediaUrl, matchedEarly.reply || undefined)
                  .catch((e: Error) => { console.error(`❌ Scripted reply ${srMediaType} send failed:`, e.message); return null; })
              : await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id as string, cleanPhone, matchedEarly.reply)
                  .catch((e: Error) => { console.error('❌ Scripted reply send failed:', e.message); return null; });
            const { error: scriptedMsgErr } = await supabaseAdmin.from('messages').insert({
              tenant_id: tenant.id, conversation_id: conversation.id,
              direction: 'outbound',
              content: matchedEarly.reply || mediaUrls[0] || '',
              message_type: srMediaType ?? 'text',
              channel: 'whatsapp', status: sendResult ? 'sent' : 'failed',
              ai_generated: false, wa_message_id: sendResult?.messageId ?? null,
              ...(mediaUrls[0] && {
                media_url: mediaUrls[0],
                media_caption: matchedEarly.reply || null,
              }),
            });
            if (scriptedMsgErr) {
              console.error('❌ Scripted reply message insert failed:', scriptedMsgErr.message);
            }
          }
        }
        // Scripted reply exits before step 18, so schedule follow-ups here.
        // Run for EVERY scripted reply (not just first message) so the 30-min
        // timer resets whenever the lead re-engages. Awaited — fire-and-forget
        // is unreliable on serverless.
        if (lead?.id) {
          const _srNow = Date.now();
          const _srFuConfigs = [
            { enabled: !!tenant.followup_30min, type: '30min',  delayMs: 30 * 60 * 1000 },
            { enabled: !!tenant.followup_3hr,   type: '3hr',    delayMs: 3 * 60 * 60 * 1000 },
            { enabled: !!tenant.followup_24hr,  type: '24hr',   delayMs: 24 * 60 * 60 * 1000 },
            { enabled: !!tenant.followup_7day,  type: '7day',   delayMs: 7 * 24 * 60 * 60 * 1000 },
          ];
          const _srFuRows = _srFuConfigs.filter(c => c.enabled).map(c => ({
            id: randomUUID(),
            tenant_id: tenant.id,
            lead_id: lead!.id,
            conversation_id: conversation?.id ?? null,
            follow_up_type: c.type,
            scheduled_at: new Date(_srNow + c.delayMs).toISOString(),
            message: null,
            ai_generated: true,
            status: 'pending',
          }));
          if (_srFuRows.length > 0) {
            try {
              await supabaseAdmin.from('follow_ups')
                .upsert(_srFuRows, { onConflict: 'id', ignoreDuplicates: true });
              console.log(`⚡⏰ ${_srFuRows.length} follow-up(s) scheduled after scripted reply for lead ${lead!.id}`);
            } catch (fuErr: any) {
              console.error('⚡⏰ Failed to schedule follow-ups after scripted reply:', fuErr?.message || fuErr);
            }
          } else {
            console.log(`⚡⏰ No follow-ups enabled for tenant ${tenant.id} — skipping`);
          }
        }
        return;
      }
    }
  }

  // Off-hours guard: send ONE notice per 6-hour closed window per conversation.
  // Race-safe: acquireOffHoursLock uses Redis SET NX (atomic) — only the FIRST
  // concurrent request can acquire the lock; all others see 'already_sent'.
  //
  // Only fires when the tenant has explicitly enabled the off-hours auto-reply
  // (off_hours_enabled). Without that flag the assistant answers 24/7 — there is
  // no longer any "silent" off-hours behavior driven purely by working_hours.
  // A human-handoff request ("talk to a human", "book a demo with the team") is
  // NEVER swallowed by the closed notice — it falls through to the AI + escalation
  // path so staff still get notified even outside business hours.
  if (
    tenant.off_hours_enabled &&
    isBusinessOpen === false &&
    businessHoursStr &&
    !isHumanHandoffRequest(msg.text)
  ) {
    const lockResult = await acquireOffHoursLock(conversation.id);

    let offHoursNoticeSent: boolean;
    if (lockResult === 'use_db_fallback') {
      // Redis unavailable — fall back to DB query (small race window is acceptable)
      const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
      const { data: recentMsg } = await supabaseAdmin
        .from('messages')
        .select('id')
        .eq('conversation_id', conversation.id)
        .eq('direction', 'outbound')
        .eq('ai_generated', false)
        .gte('created_at', sixHoursAgo)
        .limit(1)
        .maybeSingle();
      offHoursNoticeSent = !!recentMsg;
    } else {
      offHoursNoticeSent = lockResult === 'already_sent';
    }

    if (offHoursNoticeSent) {
      console.log(`🌙 Off-hours: notice already sent for ${cleanPhone}, continuing with AI`);
      // intentionally falls through — AI handles subsequent closed-hours messages
    } else {
      const offHoursMsg = (tenant.off_hours_message as string) ||
        `We're currently closed. Our hours are ${businessHoursStr} (IST). We'll get back to you as soon as we open! 🙏`;
      if (decryptedAccessToken && tenant.wa_phone_number_id) {
        await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id as string, cleanPhone, offHoursMsg);
        await supabaseAdmin.from('messages').insert({
          tenant_id: tenant.id, conversation_id: conversation.id,
          direction: 'outbound', content: offHoursMsg,
          message_type: 'text', channel: 'whatsapp',
          status: 'sent', ai_generated: false,
        });
      }
      console.log(`🌙 Off-hours: sent off-hours notice to ${cleanPhone}`);
      return;
    }
  }

  // 11. AI Cost Cap Checks
  const aiLimit = tenant.ai_conversation_limit ?? 1000;
  const aiUsed = tenant.ai_conversations_this_month ?? 0;
  if (aiUsed >= aiLimit) {
    console.log(`⚠️ Tenant ${tenant.id} hit AI limit (${aiUsed}/${aiLimit}). Skipping AI reply.`);
    return;
  }

  // isFirstMessage = brand-new contact OR returning after a 24h idle gap (session
  // expired). Both cases re-send the welcome message. sessionExpired was previously
  // calculated but never wired into this flag, so returning customers always fell
  // through to the "ongoing conversation" path and got a generic AI reply instead
  // of their configured welcome message.
  // Race-condition guard: when a user sends multiple messages rapidly, several
  // concurrent webhook calls may all see activeExistingConv === null (the first
  // call's conversation insert hasn't committed yet). Without a gate, ALL of them
  // would fire the welcome message/flow. We use Redis SET NX to let exactly ONE
  // concurrent call claim "first message" ownership — the rest proceed as non-first.
  let isFirstMessage = activeExistingConv === null || sessionExpired;
  // Redis dedup only for truly new contacts: concurrent bursts from the same new
  // sender can all see activeExistingConv===null before the first insert commits.
  // Session-expired returning customers are a single sequential message — no burst.
  if (isFirstMessage && activeExistingConv === null) {
    const redis = getRedisClient();
    if (redis) {
      try {
        const claimed = await redis.set(
          `welcome:${tenant.id}:${cleanPhone}`,
          '1',
          'EX', 120,
          'NX'
        );
        if (!claimed) {
          isFirstMessage = false;
          console.log(`🔒 Welcome dedup: another call already claimed first-message for ${cleanPhone}`);
        }
      } catch {}
    }
  }

  // 12+13. Fire the AI-context batch speculatively BEFORE the flow engine so its
  // DB time (~200-300ms) overlaps with the flow engine's own DB check (~50-150ms).
  // All 7 queries are pure reads — no side effects. If flows handle the message
  // the results are simply discarded; otherwise they're ready (or very close) when
  // the AI needs them, saving ~100-150ms on every non-flow message.
  const _aiBatchPromise = Promise.all([
    supabaseAdmin
      .from('messages')
      .select('direction, content, ai_generated, raw_webhook')
      .eq('conversation_id', conversation.id)
      // Defence-in-depth: also filter by tenant_id so a race-condition that assigns
      // a conversation to the wrong tenant never bleeds another tenant's history into
      // this AI context. The admin client bypasses RLS so we enforce it explicitly.
      .eq('tenant_id', tenant.id)
      // Staff alerts sent to this number (platformSend) are not part of the
      // customer conversation — never feed them to the AI as its own replies.
      .or(NOT_PLATFORM_ALERT_FILTER)
      .order('created_at', { ascending: false })
      .limit(20),
    supabaseAdmin
      .from('smart_rules')
      .select('name, trigger_source, ai_summary')
      .eq('tenant_id', tenant.id)
      .eq('status', 'active'),
    supabaseAdmin
      .from('agent_configs')
      .select('agent_name, routing_keywords, bot_name, bot_personality, system_prompt')
      .eq('tenant_id', tenant.id)
      .eq('is_active', true),
    // Look up customer's most recent confirmed/pending booking so AI can handle cancel/modify
    supabaseAdmin
      .from('restaurant_bookings')
      .select('reservation_id, booking_date, slot_time, party_size, booking_status, customer_name')
      .eq('restaurant_id', tenant.id)
      .eq('customer_phone', cleanPhone)
      .in('booking_status', ['confirmed', 'pending'])
      .order('booking_date', { ascending: false })
      .limit(1)
      .maybeSingle(),
    // Fetch KB doc text directly (no embedding — fast, exclude media assets by file_type;
    // every upload has a file_url, so filtering on file_url dropped ALL knowledge)
    supabaseAdmin
      .from('knowledge_docs')
      .select('filename, content_text')
      .eq('tenant_id', tenant.id)
      .or(TEXT_KNOWLEDGE_DOC_FILTER)
      .neq('content_text', '')
      .limit(5),
    // Check if any docs have stored embeddings (for conditional RAG)
    supabaseAdmin
      .from('knowledge_docs')
      .select('id')
      .eq('tenant_id', tenant.id)
      .not('embedding', 'is', null)
      .limit(1),
    // Fetch sendable media files (videos, images, PDFs with file_url)
    supabaseAdmin
      .from('knowledge_docs')
      .select('id, filename, file_type, file_url, meta_media_id, title, description, category')
      .eq('tenant_id', tenant.id)
      .not('file_url', 'is', null)
      .limit(50),
  ]);

  // 12. Flow Engine Execution (runs concurrently with _aiBatchPromise above)
  try {
    const flowHandled = await runFlowsForMessage(
      tenant.id,
      msg.text,
      cleanPhone,
      conversation.id,
      lead?.id ?? null,
      isFirstMessage,
      msg.type,        // "text" | "interactive" | "button" — for button_trigger matching
      msg.buttonId,    // raw button reply id from Meta
      msg.referral     // Meta ad referral (undefined when not from a CTWA ad)
    );
    if (flowHandled) {
      console.log(`✅ Flow engine handled message for conversation ${conversation.id}, skipping AI`);
      return;
    }
  } catch (flowErr) {
    console.error('❌ Flow engine error (falling back to AI):', (flowErr as Error).message);
  }
  perf('flows_done');

  const storedMsgCount = conversation.message_count ?? 0;

  // 13. Await the speculative batch (started before flows — likely already resolved)
  const [
    { data: recentMsgs },
    { data: smartRulesRows },
    { data: agentRows },
    { data: existingBookingRow },
    { data: kbDocs },
    { data: kbEmbedCheck },
    { data: kbMediaFiles },
  ] = await _aiBatchPromise;

  // Recover CTWA referral context across follow-up messages in the same conversation.
  // Meta only attaches `referral` to the very first ad-click message; if the customer
  // immediately sends a second message (e.g. "Price") before or after the first reply,
  // recovering the referral from recentMsgs ensures the AI still knows which ad product
  // the customer is asking about.
  const recentAdReferral = !msg.referral
    ? (recentMsgs || [])
        .map(m => (m as { raw_webhook?: { referral?: typeof msg.referral } }).raw_webhook?.referral)
        .find(ref => ref && isCtwaReferral(ref))
    : undefined;
  const effectiveReferral = msg.referral || recentAdReferral;
  if (!ctwaContext && effectiveReferral) {
    ctwaContext = getCampaignContextForAI(effectiveReferral);
  }

  const history = (recentMsgs || [])
    .reverse()
    .slice(0, -1) // Exclude current message
    .map(m => ({
      role: m.direction === 'inbound' ? 'user' as const : 'assistant' as const,
      content: m.content,
      ai_generated: m.ai_generated,
    }));

  // True if the bot has NEVER sent an AI reply in this conversation.
  // Off-hours notices are outbound but NOT ai_generated — they must not count
  // as "already greeted". A customer who got only an off-hours notice should
  // still receive the configured welcome message on their next message.
  const hasAIReplies = (recentMsgs || []).some(
    m => m.direction === 'outbound' && m.ai_generated
  );

  const wasRecentlyHandedOff = !!conversation.handoff_assigned_at &&
    (Date.now() - new Date(conversation.handoff_assigned_at as string).getTime()) < SESSION_EXPIRY_MS;
  const hasSubstantialHistory = storedMsgCount > 3;

  // Definitive 24h guard: if ANY message was exchanged within 24 hours, this is
  // NOT a first contact — never re-greet. This is more reliable than message_count
  // (requires a DB trigger) or hasAIReplies (only checks last 20 messages).
  const lastMsgAt = conversation.last_message_at as string | null;
  const hasRecentActivity = !!lastMsgAt &&
    (Date.now() - new Date(lastMsgAt).getTime()) < SESSION_EXPIRY_MS;

  let isFirstMessageForAI = (
    !hasAIReplies && !wasRecentlyHandedOff && !hasSubstantialHistory && !hasRecentActivity
  ) || (sessionExpired && !wasRecentlyHandedOff);
  if (isFirstMessageForAI && !isFirstMessage) {
    const redis = getRedisClient();
    if (redis) {
      try {
        const welcomeSent = await redis.get(`welcome:${tenant.id}:${cleanPhone}`);
        if (welcomeSent) isFirstMessageForAI = false;
      } catch {}
    }
  }

  perf('parallel_fetch_done');

  // ── P0: per-sender flood protection + AI cost ceiling ──────────────────────
  // Bound runaway Gemini spend and webhook abuse BEFORE any expensive work
  // (RAG embedding, typing indicator, model call). Both checks fail OPEN when
  // Redis is unavailable so a cache outage never blocks real customer traffic.
  const floodCheck = await checkSenderRateLimit(cleanPhone);
  if (!floodCheck.allowed) {
    // Sustained flood from one sender — drop silently (no AI, no outbound) to
    // avoid amplifying cost and tripping Meta's own per-number rate limits.
    console.warn(`⏱️ Rate-limited inbound from ${cleanPhone} (tenant ${tenant.id}) — dropping`);
    return;
  }

  const plan = (tenant.plan as string) || 'starter';
  const [dailyOk, monthly] = await Promise.all([
    checkDailyAICostLimit(tenant.id, plan),
    checkAICostLimit(tenant.id, plan),
  ]);
  if (!dailyOk || !monthly.allowed) {
    // Tenant has hit their plan's AI usage cap — reply gracefully without
    // calling Gemini so they stop burning tokens past the limit.
    console.warn(`💰 AI cost cap reached: tenant=${tenant.id} plan=${plan} used=${monthly.usedTokens}/${monthly.limitTokens} daily_ok=${dailyOk}`);
    if (decryptedAccessToken && tenant.wa_phone_number_id) {
      await sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id as string, cleanPhone, AI_FALLBACK_MESSAGE).catch(() => {});
    }
    return;
  }

  // RAG (semantic doc search) only earns its ~500-700ms embedding round-trip
  // when there are MORE docs than we'd inject anyway. The batch above already
  // fetched up to 5 docs; if it returned fewer than 5, that IS the tenant's
  // entire knowledge base, so ranking can't change which docs the AI sees —
  // we skip the embedding call and feed those docs directly. RAG still runs
  // for large knowledge bases (5+ docs) where it picks the best matches.
  const KB_FETCH_LIMIT = 5;
  let knowledgeRows: Array<{ filename: string; content_text: string }> = (kbDocs || []) as Array<{ filename: string; content_text: string }>;
  const needsTextRag = !!(kbEmbedCheck && kbEmbedCheck.length > 0 && (kbDocs?.length ?? 0) >= KB_FETCH_LIMIT);
  // Media candidates are always retrieved semantically (never dumped in full —
  // a tenant can have dozens of unlabeled photos) whenever any sendable media
  // exists. Run alongside the text RAG call rather than after it so the two
  // Gemini embedding round-trips overlap instead of stacking latency.
  const hasMedia = (kbMediaFiles?.length ?? 0) > 0;
  const hasShopify = !!tenant.shopify_store_url;
  // Shiprocket shipments only exist for Shopify orders in this MVP slice —
  // no point checking a separate connection flag if Shopify isn't even connected.
  const hasShiprocket = hasShopify;

  // Enrich the RAG + Shopify query when the customer arrives from a Meta CTWA ad
  // (e.g. "Hello! Can I get more info on this?" where the product name is only in
  // msg.referral.body / headline) or sends a short follow-up ("Price", "How much").
  const recentContextMessages = [
    ...history.slice(-4).reverse().map(h => h.content),
    ...((lead as { notes?: string } | null)?.notes ? [String((lead as { notes?: string }).notes)] : []),
  ].filter(Boolean);
  const ragQuery = effectiveReferral
    ? [msg.text, effectiveReferral.headline, effectiveReferral.body].filter(Boolean).join('\n')
    : (msg.text.trim().length < 25 && recentContextMessages.length > 0
      ? [msg.text, recentContextMessages[0]].join(' — ')
      : msg.text);

  const [ragDocs, mediaCandidates, shopifyContext, shiprocketContext] = await Promise.all([
    needsTextRag ? retrieveRelevantDocs(tenant.id, ragQuery, 3).catch(() => []) : Promise.resolve([]),
    hasMedia ? retrieveRelevantMedia(tenant.id, ragQuery, 8, 0.35).catch(() => []) : Promise.resolve([]),
    hasShopify ? getShopifyContext({
      tenantId: tenant.id,
      message: msg.text,
      lead: lead ? { phone: (lead as { phone?: string }).phone, email: (lead as { email?: string }).email, shopify_customer_id: (lead as { shopify_customer_id?: string }).shopify_customer_id, notes: (lead as { notes?: string }).notes } : null,
      referral: effectiveReferral,
      recentMessages: recentContextMessages,
    }).catch(() => null) : Promise.resolve(null),
    hasShiprocket ? getShiprocketContext({
      tenantId: tenant.id,
      message: msg.text,
      lead: lead ? { phone: (lead as { phone?: string }).phone, email: (lead as { email?: string }).email } : null,
    }).catch(() => null) : Promise.resolve(null),
  ]);
  if (ragDocs.length > 0) knowledgeRows = ragDocs;

  const lowerMsgText = msg.text.toLowerCase();
  type AgentRow = { agent_name: string; routing_keywords: string[]; bot_name?: string; bot_personality?: string; system_prompt?: string };
  const activeAgents = (agentRows as AgentRow[] | null) ?? [];

  // 1. Try keyword match first
  // 2. Fall back to a "default" agent — one with no routing keywords configured (catch-all)
  // This is how trained behavior flows even without keywords
  const matchedAgent =
    activeAgents.find(agent =>
      agent.routing_keywords?.length > 0 &&
      agent.routing_keywords.some((kw: string) => kwWordMatch(lowerMsgText, kw))
    ) ??
    activeAgents.find(agent => !agent.routing_keywords || agent.routing_keywords.length === 0) ??
    null;

  // ── Media Rules: resolve owner-defined topic -> file associations, and ──
  // force those files into the candidate list regardless of whether this
  // particular message's embedding similarity would have surfaced them —
  // the AI (not embedding-similarity) decides whether the rule's topic
  // genuinely applies, per MEDIA RULES in the prompt.
  type KbMediaFull = { id: string; filename: string; file_type: string; file_url: string; meta_media_id: string | null; title: string | null; description: string | null; category: string | null };
  const allKbMedia = (kbMediaFiles || []) as KbMediaFull[];
  const rawMediaRules = (tenant.media_rules || []) as Array<{ topic: string; docIds: string[] }>;
  const resolvedMediaRules = rawMediaRules
    .map(r => ({
      topic: r.topic,
      files: (r.docIds || [])
        .map(id => allKbMedia.find(f => f.id === id))
        .filter((f): f is KbMediaFull => !!f)
        .map(f => ({ filename: f.filename, title: f.title || '', description: f.description || '', category: f.category || '' })),
    }))
    .filter(r => r.topic?.trim() && r.files.length > 0);

  const ruledFilenames = new Set(resolvedMediaRules.flatMap(r => r.files.map(f => f.filename)));
  const semanticFilenames = new Set(mediaCandidates.map(m => m.filename));

  // ── Guidelines-referenced files: any exact uploaded filename mentioned ──
  // in the free-text Staff Guidelines is also a valid, force-included
  // candidate. Cross-checked against the real catalog so a typo or a name
  // that doesn't match any actual upload is silently ignored rather than
  // causing a broken send.
  const guidelinesText = (tenant.system_prompt || '').toLowerCase();
  const guidelinesFilenames = new Set(
    guidelinesText ? allKbMedia.filter(f => guidelinesText.includes(f.filename.toLowerCase())).map(f => f.filename) : []
  );

  const forcedCandidates = [...new Set([...ruledFilenames, ...guidelinesFilenames])]
    .filter(fn => !semanticFilenames.has(fn))
    .map(fn => allKbMedia.find(f => f.filename === fn))
    .filter((f): f is KbMediaFull => !!f)
    .map(f => ({
      filename: f.filename, file_type: f.file_type, title: f.title || '',
      description: f.description || '', tags: [] as string[], category: f.category || '',
      similarity: 1, // business rule or guidelines mention — always shown as a top candidate, not embedding-ranked
    }));

  const baseConfig = getTenantConfig(tenant);
  const tenantConfig = {
    ...baseConfig,
    isFirstMessage: isFirstMessageForAI,
    ctwaContext,
    // Business hours status — AI uses this to avoid confirming bookings while closed
    ...(businessHoursStr !== undefined ? {
      businessIsOpen: isBusinessOpen ?? true,
      businessCurrentTime: businessCurrentTimeIST,
      businessHours: businessHoursStr,
    } : {}),
    smartRules: (smartRulesRows || []) as Array<{ name: string; trigger_source: string; ai_summary: string }>,
    knowledgeDocs: knowledgeRows,
    hasShopify,
    shopifyContextText: shopifyContext ? renderShopifyContextForPrompt(shopifyContext) : null,
    shiprocketContextText: shiprocketContext ? renderShiprocketContextForPrompt(shiprocketContext) : null,
    mediaCandidates: [
      ...mediaCandidates.map(m => ({
        filename:    m.filename,
        file_type:   m.file_type,
        title:       m.title,
        description: m.description,
        tags:        m.tags,
        category:    m.category,
        similarity:  m.similarity,
      })),
      ...forcedCandidates,
    ],
    mediaRules: resolvedMediaRules,
    // Inject existing booking so AI can handle cancel/modify requests
    existingBooking: existingBookingRow ? {
      reservationId:  (existingBookingRow as any).reservation_id,
      date:           (existingBookingRow as any).booking_date,
      time:           (existingBookingRow as any).slot_time,
      partySize:      (existingBookingRow as any).party_size,
      status:         (existingBookingRow as any).booking_status,
      customerName:   (existingBookingRow as any).customer_name,
    } : null,
    // Repeat-visitor recognition
    visitCount:    (lead?.visit_count as number) ?? 0,
    lastVisitDate: (lead?.last_visit_date as string) ?? null,
    // So the AI only asks for the customer's name once, ever. Only a
    // self-provided, sanitized name is passed — never the WhatsApp profile name.
    knownCustomerName: sanitizeName(lead?.name as string),
    ...(matchedAgent ? {
      botName: matchedAgent.bot_name || baseConfig.botName,
      botPersonality: matchedAgent.bot_personality || baseConfig.botPersonality,
      systemPrompt: matchedAgent.system_prompt || baseConfig.systemPrompt,
    } : {}),
    // Post-handoff context: tell the AI that a human agent was just handling
    // this conversation so it continues naturally instead of restarting.
    resumingFromHandoff: wasRecentlyHandedOff && !isFirstMessageForAI,
  };
  const context = (conversation.context as Record<string, any>) || {};

  // Show "typing…" to the customer while the AI generates. Fire-and-forget:
  // we're past the bot_paused / escalation guards, so the bot WILL reply, and
  // WhatsApp clears the bubble the moment our reply lands (or after 25s).
  if (decryptedAccessToken && tenant.wa_phone_number_id) {
    sendTypingIndicator(decryptedAccessToken, tenant.wa_phone_number_id, msg.messageId).catch(() => {});
  }

  const _aiStart = Date.now();
  let aiResponse;
  try {
    aiResponse = await processMessageWithAI(
      msg.text,
      history,
      context,
      tenantConfig,
      tenant.id
    );
  } catch (err) {
    console.error('❌ Meta: AI engine error:', err);
    Sentry.captureException(err);
    // Alert operator — customer received no reply. Debounced 5 min per tenant
    // so a sustained Vertex outage doesn't flood the inbox.
    notifyAdmin({
      dedupeKey: `ai-engine-fail:${tenant.id}`,
      subject: `AI engine error — ${tenant.business_name || tenant.id}`,
      summary:
        `The AI engine failed to generate a reply. Customers messaging this tenant ` +
        `are receiving no response. Check Vertex AI status and Vercel function logs.`,
      context: {
        tenantId: tenant.id,
        businessName: tenant.business_name,
        recipient: cleanPhone,
        error: (err as Error).message,
        messagePreview: msg.text?.slice(0, 120),
      },
    }).catch((e) => console.error('notifyAdmin failed:', (e as Error).message));
    return;
  }
  const aiLatencyMs = Date.now() - _aiStart;
  perf('ai_done');

  if (!aiResponse?.reply) {
    console.warn(`⚠️ Meta: AI returned empty reply for tenant ${tenant.id}, conversation ${conversation.id}`);
    return;
  }

  // 13a2. Product-link safety net: rewrite/drop any Shopify product URL the
  // model invented instead of copying verbatim from matched_products (e.g.
  // stitching variant text into the slug) so we never ship a dead link.
  if (shopifyContext) {
    aiResponse.reply = reconcileProductLinks(aiResponse.reply, shopifyContext);
  }

  // 13b. Increment AI conversation counter. AWAITED — this counter feeds the
  // AI cost cap (ai_conversations_this_month vs ai_conversation_limit). A
  // fire-and-forget write that dies on serverless freeze undercounts usage
  // and lets tenants blow past their AI budget.
  await supabaseAdmin.rpc('increment_ai_conversations', { p_tenant_id: tenant.id });

  // 14. Payment Links Injection
  if (aiResponse.extractedData?.requestPayment === 'true') {
    const amount = parseFloat(aiResponse.extractedData?.paymentAmount || '0');
    if (amount > 0) {
      const link = await createPaymentLink({
        amount,
        description: `Payment for ${tenant.business_name || 'booking'}`,
        customerName: aiResponse.extractedData?.name || undefined,
        customerPhone: cleanPhone,
        customerEmail: aiResponse.extractedData?.email || undefined,
      }).catch(() => null);
      if (link) {
        aiResponse.reply = `${aiResponse.reply}\n\n💳 Pay here: ${link}`;
      }
    }
  }

  // 14b. Custom keyword escalation override — runs after AI so existing shouldEscalate=true is preserved.
  // If the message contains a tenant-defined keyword and AI didn't already escalate, force it now.
  const customEscKeywords: string[] = tenant.escalation_keywords || [];
  if (
    customEscKeywords.length > 0 &&
    !aiResponse.shouldEscalate &&
    customEscKeywords.some((kw) => kw.trim() && kwWordMatch(msg.text?.toLowerCase() || '', kw))
  ) {
    aiResponse.shouldEscalate = true;
    aiResponse.escalationReason = 'keyword_match';
  }

  // 14c. Built-in human-handoff safety net — independent of the AI model AND of
  // tenant-configured keywords. Guarantees explicit "talk to a human" / "book a
  // demo with the team" requests escalate even if the model misread the intent
  // (e.g. answered with a sales pitch). This is the deterministic backstop the
  // main reply path was previously missing — it only existed in the provider-down
  // fallback, so it never fired while Gemini was healthy.
  if (!aiResponse.shouldEscalate && isHumanHandoffRequest(msg.text)) {
    aiResponse.shouldEscalate = true;
    aiResponse.escalationReason = 'human_request';
  }

  // Apply the escalation reply. A tenant's custom reply always wins; otherwise,
  // when WE forced the escalation (keyword / human request), replace whatever the
  // AI said (which may be an off-topic pitch) with a clean handoff line so the
  // customer isn't sold to when they asked for a person.
  if (aiResponse.shouldEscalate) {
    const bizPhoneDigits = (tenant.business_phone || '').replace(/\D/g, '').slice(-10);
    const replyAlreadyHasPhone = bizPhoneDigits.length === 10 && aiResponse.reply.replace(/\D/g, '').includes(bizPhoneDigits);
    if (tenant.escalation_reply?.trim()) {
      aiResponse.reply = tenant.escalation_reply.trim();
    } else if ((aiResponse.escalationReason === 'human_request' || aiResponse.escalationReason === 'keyword_match') && !replyAlreadyHasPhone) {
      aiResponse.reply = `I'm connecting you with ${tenant.staff_name || 'our team'} right away 🙏 They'll be with you shortly.`;
    }
  }

  // 15. Send reply via Meta
  let metaMsgId: string | null = null;
  let sendFailureMsg: string | null = null;
  // The thrown error itself, kept alongside its message: MetaApiError carries
  // error.code and error_subcode, and the (code, subcode) PAIR is what tells a
  // tenant-wide credential outage apart from a one-off rejected message.
  // Flattening it to a string first is what made the Globesome outage
  // unclassifiable for 25 days.
  let sendFailureErr: unknown = null;
  // welcomeImageSentToMeta: image+caption reached Meta (regardless of DB outcome).
  //   Used to prevent a duplicate text send when the image DB insert fails.
  // welcomeImageSavedToDB: image row is in DB — step 16 text insert must be skipped.
  let welcomeImageSentToMeta = false;
  let welcomeImageSavedToDB = false;
  let buttonsSentSuccessfully = false;
  if (!decryptedAccessToken || !tenant.wa_phone_number_id) {
    sendFailureMsg = !decryptedAccessToken
      ? 'missing/undecryptable wa_access_token'
      : 'missing wa_phone_number_id';
    console.error(`❌ Meta: ${sendFailureMsg} for tenant ${tenant.id}`);
  } else {
    try {
      // On first contact: send welcome media + text as ONE message (media with caption)
      // so WhatsApp delivers them atomically — no ordering race between two requests.
      // Supports images, videos, and documents stored in welcome_image_url.
      if (isFirstMessageForAI && tenantConfig.welcomeImageUrl) {
        const welcomeMediaType = mediaTypeFromUrl(tenantConfig.welcomeImageUrl);
        const welcomeSignedUrl = await toSignedMediaUrl(tenantConfig.welcomeImageUrl, tenant.id);
        let welcomeMediaResult: { messageId: string; status: string } | null = null;
        if (!welcomeSignedUrl) {
          console.error(`⚠️ Meta: welcome ${welcomeMediaType} is not readable by this tenant, falling back to text only`);
        } else {
          await sendMediaMessage(
            decryptedAccessToken,
            tenant.wa_phone_number_id,
            cleanPhone,
            welcomeMediaType,
            welcomeSignedUrl,
            // Videos/documents don't support captions on WhatsApp — send text separately
            welcomeMediaType === 'image' ? aiResponse.reply : undefined
          ).then((r) => { welcomeMediaResult = r; }).catch(mediaErr => {
            console.error(`⚠️ Meta: welcome ${welcomeMediaType} send failed, falling back to text only:`, (mediaErr as Error).message);
          });
        }
        // For images: caption is delivered atomically with the media.
        // Save the image row now with the REAL wamid so:
        //   (a) it shows as an image in the dashboard, and
        //   (b) the unique index on wa_message_id is satisfied by a real per-message ID
        //       (the old hardcoded 'welcome-image-with-caption' string collided globally —
        //       messages were sent via Meta but silently lost from the Fourvia Chat inbox).
        if (welcomeMediaResult && welcomeMediaType === 'image') {
          welcomeImageSentToMeta = true;
          const realWamid = (welcomeMediaResult as { messageId: string }).messageId || null;
          const { error: imgInsertErr } = await supabaseAdmin.from('messages').insert({
            tenant_id: tenant.id,
            conversation_id: conversation.id,
            direction: 'outbound',
            content: aiResponse.reply,
            message_type: 'image',
            channel: 'whatsapp',
            sender_id: null,
            status: 'sent',
            ai_generated: true,
            ai_latency_ms: aiLatencyMs,
            wa_message_id: realWamid,
            media_url: tenantConfig.welcomeImageUrl,
            media_caption: aiResponse.reply,
          });
          if (imgInsertErr) {
            console.error('❌ Meta: failed to save welcome image message:', imgInsertErr.message);
            // Image was delivered to customer — do NOT send text (would be a duplicate).
            // Step 16 will save a fallback text row with wa_message_id: null.
          } else {
            welcomeImageSavedToDB = true;
            metaMsgId = realWamid; // real wamid for downstream status tracking
          }
        }
        // For video/document: caption not supported, fall through to send text too.
      }

      // Only send a text message if the image was NOT already delivered to the customer.
      if (!metaMsgId && !welcomeImageSentToMeta) {
        const quickReplies = (aiResponse.buttons || []).filter(b => b.type === 'quick_reply');
        const urls = (aiResponse.buttons || []).filter(b => b.type === 'url');
        const calls = (aiResponse.buttons || []).filter(b => b.type === 'call');

        // Append multiple URL buttons and call buttons to the text response directly
        // to work around WhatsApp structural limits (cannot mix url/call with quick replies in one payload)
        let extraText = '';
        if (urls.length > 0) {
          const isSingleNativeUrl = urls.length === 1 && quickReplies.length === 0 && calls.length === 0;
          if (!isSingleNativeUrl) {
            extraText += '\n\n🔗 Links:';
            urls.forEach(u => {
              if (u.url) extraText += `\n👉 ${u.title}: ${u.url}`;
            });
          }
        }
        if (calls.length > 0) {
          extraText += '\n\n📞 Contacts:';
          calls.forEach(c => {
            if (c.phone) extraText += `\n👉 ${c.title}: ${c.phone}`;
          });
        }
        if (extraText) {
          aiResponse.reply += extraText;
        }

        // Send dispatch logic
        if (quickReplies.length > 0) {
          try {
            const mappedReplies = quickReplies
              .map((b, i) => ({ id: b.id || `ai_btn_${i}`, title: b.title }))
              .slice(0, 3);
            const result = await sendInteractiveButtonsMessage(
              decryptedAccessToken,
              tenant.wa_phone_number_id,
              cleanPhone,
              aiResponse.reply,
              mappedReplies
            );
            metaMsgId = result.messageId;
            buttonsSentSuccessfully = true;
            aiResponse.buttons = quickReplies.slice(0, 3);
          } catch (btnErr) {
            console.error('⚠️ Meta: failed to send AI reply as interactive buttons, falling back to text:', (btnErr as Error).message);
            const result = await sendTextMessage(
              decryptedAccessToken,
              tenant.wa_phone_number_id,
              cleanPhone,
              aiResponse.reply
            );
            metaMsgId = result.messageId;
          }
        } else if (urls.length === 1 && calls.length === 0) {
          try {
            const targetUrl = urls[0];
            const result = await sendInteractiveUrlButtonMessage(
              decryptedAccessToken,
              tenant.wa_phone_number_id,
              cleanPhone,
              aiResponse.reply,
              targetUrl.title,
              targetUrl.url!
            );
            metaMsgId = result.messageId;
            buttonsSentSuccessfully = true;
          } catch (urlErr) {
            console.error('⚠️ Meta: failed to send AI reply as interactive URL button, falling back to text:', (urlErr as Error).message);
            const result = await sendTextMessage(
              decryptedAccessToken,
              tenant.wa_phone_number_id,
              cleanPhone,
              aiResponse.reply
            );
            metaMsgId = result.messageId;
          }
        } else {
          const result = await sendTextMessage(
            decryptedAccessToken,
            tenant.wa_phone_number_id,
            cleanPhone,
            aiResponse.reply
          );
          metaMsgId = result.messageId;
        }
      }
    } catch (sendErr) {
      sendFailureMsg = (sendErr as Error).message;
      sendFailureErr = sendErr;
      console.error('❌ Meta: failed to send AI reply:', sendFailureMsg);
      Sentry.captureException(sendErr);
    }

    // 15b. Send media attachment(s) if AI requested any (semantic retrieval —
    // see mediaCandidates above — capped server-side as defense in depth even
    // though the prompt already instructs the same caps).
    const mediaFilenames = aiResponse.extractedData?.mediaToSend;
    if (Array.isArray(mediaFilenames) && mediaFilenames.length > 0 && decryptedAccessToken && tenant.wa_phone_number_id) {
      type KbMedia = { id: string; filename: string; file_type: string; file_url: string; meta_media_id: string | null };
      const allMedia = (kbMediaFiles || []) as KbMedia[];
      const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp']);
      const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm']);
      const MAX_IMAGES = 3, MAX_VIDEOS = 1, MAX_PDFS = 1;
      let imageCount = 0, videoCount = 0, pdfCount = 0;

      for (const filename of mediaFilenames) {
        const matchedMedia = allMedia.find(f => f.filename === filename);
        if (!matchedMedia?.file_url) continue;

        if (IMAGE_EXTS.has(matchedMedia.file_type)) {
          if (imageCount >= MAX_IMAGES) continue;
          imageCount++;
        } else if (VIDEO_EXTS.has(matchedMedia.file_type)) {
          if (videoCount >= MAX_VIDEOS) continue;
          videoCount++;
        } else if (matchedMedia.file_type === 'pdf') {
          if (pdfCount >= MAX_PDFS) continue;
          pdfCount++;
        }

        const accessToken = decryptedAccessToken;
        const phoneNumberId = tenant.wa_phone_number_id;

        try {
          const mType = mediaTypeFromUrl(matchedMedia.filename);
          const mimeType = mType === 'video' ? 'video/mp4' : mType === 'document' ? 'application/pdf' : 'image/jpeg';
          let mediaResult: { messageId: string; status: string } | null = null;

          // Try the cached Meta media ID first — avoids re-uploading the same
          // knowledge-base asset to Meta on every send.
          if (matchedMedia.meta_media_id) {
            try {
              mediaResult = await sendMediaMessageById(
                accessToken,
                phoneNumberId,
                cleanPhone,
                mType,
                matchedMedia.meta_media_id,
                mType === 'document' ? matchedMedia.filename : undefined
              );
            } catch (idErr) {
              console.warn(`⚠️ Cached Meta media ID stale for "${matchedMedia.filename}", falling back to link send:`, (idErr as Error).message);
              await supabaseAdmin.from('knowledge_docs').update({ meta_media_id: null }).eq('id', matchedMedia.id);
            }
          }

          if (!mediaResult) {
            const signedUrl = await toSignedMediaUrl(matchedMedia.file_url, tenant.id);
            if (!signedUrl) continue;

            mediaResult = await sendMediaMessage(
              accessToken,
              phoneNumberId,
              cleanPhone,
              mType,
              signedUrl,
              mType === 'document' ? matchedMedia.filename : undefined
            );

            // Opportunistically cache a Meta media ID for next time — never
            // blocks delivery (fire-and-forget), the link-based send above
            // already succeeded regardless of whether this succeeds.
            if (!matchedMedia.meta_media_id) {
              (async () => {
                try {
                  const { data: fileData } = await supabaseAdmin.storage.from('knowledge-docs').download(matchedMedia.file_url);
                  if (!fileData) return;
                  const buffer = Buffer.from(await fileData.arrayBuffer());
                  const newId = await uploadMediaToMeta(accessToken, phoneNumberId, buffer, mimeType, matchedMedia.filename);
                  await supabaseAdmin.from('knowledge_docs')
                    .update({ meta_media_id: newId, meta_media_id_uploaded_at: new Date().toISOString() })
                    .eq('id', matchedMedia.id);
                } catch (uploadErr) {
                  console.error(`media-id cache: background upload failed for "${matchedMedia.filename}":`, (uploadErr as Error).message);
                }
              })();
            }
          }

          // Store the media message in DB so it appears in the dashboard chat
          const { error: mediaInsertErr } = await supabaseAdmin.from('messages').insert({
            tenant_id: tenant.id,
            conversation_id: conversation.id,
            direction: 'outbound',
            content: matchedMedia.filename,
            message_type: mType,
            channel: 'whatsapp',
            status: 'sent',
            ai_generated: true,
            // Durable reference — NOT the 10-minute signed link used for delivery
            // (that expired and left "Image unavailable" in the inbox), and also
            // set when the send went by cached Meta media ID.
            media_url: storageRefUrl('knowledge-docs', matchedMedia.file_url),
            file_name: matchedMedia.filename,
            mime_type: mimeType,
            wa_message_id: mediaResult.messageId,
          });
          if (mediaInsertErr) console.error('Failed to store media message:', mediaInsertErr);

          // Usage analytics — append-only log + atomic counter bump
          void supabaseAdmin.from('knowledge_media_usage').insert({
            tenant_id: tenant.id,
            doc_id: matchedMedia.id,
            conversation_id: conversation.id,
            matched_query: msg.text?.slice(0, 500) || null,
          });
          void supabaseAdmin.rpc('increment_media_usage', { p_doc_id: matchedMedia.id });

          console.log(`✅ Sent media attachment "${matchedMedia.filename}" to ${cleanPhone}`);
        } catch (mediaErr) {
          console.error(`⚠️ Failed to send media "${filename}":`, (mediaErr as Error).message);
        }
      }
    }

    // 15c. Send Shopify product images if AI recommended any and the
    // matched-products context surfaced them. Cap at 2 to keep replies tidy.
    const productHandles = (aiResponse.extractedData as { sendShopifyProducts?: string[] })?.sendShopifyProducts;
    if (Array.isArray(productHandles) && productHandles.length > 0 && shopifyContext?.matched_products?.length && decryptedAccessToken && tenant.wa_phone_number_id) {
      const byHandle = new Map(shopifyContext.matched_products.map(p => [p.handle, p]));
      const sentHandles = new Set<string>();
      const MAX_PRODUCT_IMAGES = 2;
      let sent = 0;
      for (const handle of productHandles) {
        if (sent >= MAX_PRODUCT_IMAGES) break;
        const p = byHandle.get(handle) ?? resolveMatchedProductByHandle(handle, shopifyContext.matched_products);
        if (!p || sentHandles.has(p.handle)) continue;
        sentHandles.add(p.handle);
        const priceLabel = p.price_min != null
          ? (p.price_max && p.price_max !== p.price_min ? `${p.currency || ''} ${p.price_min}–${p.price_max}` : `${p.currency || ''} ${p.price_min}`)
          : '';
        const caption = [p.title, priceLabel, p.url].filter(Boolean).join('\n');
        try {
          if (p.image_url) {
            // Rich card: product image with title + price + link caption.
            const res = await sendMediaMessage(
              decryptedAccessToken,
              tenant.wa_phone_number_id as string,
              cleanPhone,
              'image',
              p.image_url,
              caption || undefined,
            );
            sent++;
            void supabaseAdmin.from('messages').insert({
              tenant_id: tenant.id,
              conversation_id: conversation.id,
              direction: 'outbound',
              content: `[Shopify product] ${p.title}`,
              message_type: 'image',
              channel: 'whatsapp',
              status: 'sent',
              ai_generated: true,
              media_url: p.image_url,
              file_name: `${handle}.jpg`,
              mime_type: 'image/jpeg',
              wa_message_id: res.messageId,
            });
          } else if (p.url) {
            // No image on this product — still deliver the link as text so the
            // customer always gets a tappable product link when they asked.
            const res = await sendTextMessage(
              decryptedAccessToken,
              tenant.wa_phone_number_id as string,
              cleanPhone,
              caption,
            );
            sent++;
            void supabaseAdmin.from('messages').insert({
              tenant_id: tenant.id,
              conversation_id: conversation.id,
              direction: 'outbound',
              content: caption,
              message_type: 'text',
              channel: 'whatsapp',
              status: 'sent',
              ai_generated: true,
              wa_message_id: res.messageId,
            });
          }
        } catch (err) {
          console.error(`⚠️ Shopify product send failed (${handle}):`, (err as Error).message);
        }
      }
    }

  }
  if (sendFailureMsg) {
    // Is this tenant OFFLINE, or did this one message just fail? A credential
    // fault (expired token, no permission on the phone number, billing block)
    // means every future send dies too, so it is recorded durably and alerted
    // on separately — the per-send alert below is throttled and was never
    // enough on its own. Not awaited: the webhook must still return 200 to
    // Meta inside its timeout.
    void noteSendFailure({
      tenantId: tenant.id,
      businessName: tenant.business_name,
      phoneNumberId: tenant.wa_phone_number_id as string | null,
      error: sendFailureErr ?? sendFailureMsg,
    }).catch((e) => console.error('noteSendFailure failed:', (e as Error).message));

    // Out-of-band: kick off the admin alert. Don't await — webhook must still
    // return 200 to Meta within timeout. The notifyAdmin path debounces.
    notifyAdmin({
      dedupeKey: `wa-send-fail:${tenant.id}`,
      subject: `WhatsApp send failed for ${tenant.business_name || tenant.id}`,
      summary:
        `AI reply was generated but Meta send failed. Customers messaging this ` +
        `tenant are not receiving any response. Check tenant credentials and ` +
        `Vercel logs immediately.`,
      context: {
        tenantId: tenant.id,
        businessName: tenant.business_name,
        recipient: cleanPhone,
        error: sendFailureMsg,
        replyPreview: aiResponse.reply.slice(0, 200),
      },
    }).catch((e) => console.error('notifyAdmin failed:', (e as Error).message));
  } else if (metaMsgId) {
    // A send that actually reached Meta is the only trustworthy proof the
    // credentials work — clear a recorded outage and announce the recovery.
    // No-ops (one indexed read) when the tenant is already healthy.
    void noteSendSuccess({
      tenantId: tenant.id,
      businessName: tenant.business_name,
      phoneNumberId: tenant.wa_phone_number_id as string | null,
    }).catch((e) => console.error('noteSendSuccess failed:', (e as Error).message));
  }
  perf('send_done');

  // 16 + 17. Save outbound message + update conversation context IN PARALLEL
  //
  // Context update uses an atomic PostgreSQL RPC (update_conversation_after_ai) that
  // merges via the || JSONB operator inside a single UPDATE statement.  PostgreSQL's
  // row-level locking serialises concurrent calls on the same conversation row, so
  // concurrent AI calls each accumulate their extracted fields rather than overwriting.
  //
  // DO NOT revert to .update({ context: fullObject }) — that is a full-overwrite
  // read-modify-write pattern and loses fields under concurrent load (proven by
  // conversation-race-test.mjs, 6/6 runs with field loss at 3+ concurrent messages).

  const BOOKING_CONTEXT_FIELDS = [
    'name', 'phone', 'email', 'guestCount', 'date', 'time', 'occasion',
    'eventType', 'companyName', 'specialRequests',
    'booking_saved', 'booking_reservation_id',
    'booking_date', 'booking_time', 'party_size',
  ];

  const prevContext = context as Record<string, any>;
  const extracted = (aiResponse.extractedData as Record<string, any>) ?? {};

  // The customer may have told us their name this turn (the AI extracts it into
  // extractedData.name). This is the ONLY way a name gets saved now — we no
  // longer seed it from the unreliable WhatsApp profile name. Sanitize before
  // storing (strip emojis/symbols; reject phone-like/garbage), save once, and
  // mirror it onto the conversation so the staff inbox shows the real name.
  if (extracted.name && extracted.name !== 'null' && lead && !lead.name) {
    const cleanName = sanitizeName(extracted.name);
    if (cleanName) {
      supabaseAdmin.from('leads').update({ name: cleanName }).eq('id', lead.id)
        .then(() => {}, () => {});
      if (conversation?.id) {
        supabaseAdmin.from('conversations').update({ sender_name: cleanName }).eq('id', conversation.id)
          .then(() => {}, () => {});
      }
    }
  }

  // Build top-level context delta: only newly extracted non-null values.
  // Existing fields not in the delta are preserved by PostgreSQL's || operator.
  // inactivity_flow_fired_* and pending_flow_node are NOT in the delta — they
  // survive untouched via ||.
  const contextDelta: Record<string, any> = {};
  for (const field of BOOKING_CONTEXT_FIELDS) {
    const v = extracted[field];
    if (v !== null && v !== undefined && v !== 'null') contextDelta[field] = v;
  }

  const newBookingIntents = ['reserve_table', 'private_event', 'corporate_booking'];
  const newBookingSteps = ['ask_guests', 'ask_date', 'ask_time', 'ask_name', 'ask_phone'];
  const isNewBookingFlow =
    newBookingIntents.includes(aiResponse.intent) ||
    newBookingSteps.includes(aiResponse.nextStep);

  // Booking reset: new booking started after a previous one completed.
  // Explicitly zero out old booking fields in the delta so || overwrites them.
  const isBookingReset = isNewBookingFlow && !!prevContext.booking_saved;
  if (isBookingReset) {
    console.log(`🔄 New booking flow detected — resetting booking_saved flag`);
    contextDelta.booking_saved = false;
    contextDelta.booking_reservation_id = null;
    for (const f of ['date', 'time', 'guestCount', 'name', 'phone']) {
      contextDelta[f] = extracted[f] ?? null;
    }
  }

  // Build booking_state delta: only the fields extracted by THIS message.
  // The DB function merges this into the existing booking_state atomically.
  const bsFieldMap: [string, string][] = [
    ['guest_count', 'guestCount'],
    ['date',        'date'],
    ['time',        'time'],
    ['name',        'name'],
    ['phone',       'phone'],
  ];
  const bookingStateDelta: Record<string, unknown> = {};
  for (const [bsKey, extractKey] of bsFieldMap) {
    const v = extracted[extractKey];
    if (v && v !== 'null') bookingStateDelta[bsKey] = v;
  }
  if (contextDelta.booking_saved) {
    bookingStateDelta.booking_confirmed = true;
    if (contextDelta.booking_reservation_id) {
      bookingStateDelta.reservation_id = contextDelta.booking_reservation_id;
    }
  }

  // Run BOTH DB writes in parallel — saves ~30-60ms
  // welcomeImageSavedToDB: image row already inserted inside step 15 with the real
  // wamid; skip this text insert to avoid a duplicate outbound row.
  // welcomeImageSentToMeta && !welcomeImageSavedToDB: image reached customer but DB
  // insert failed — save a fallback text row with wa_message_id: null (null is always
  // safe for the unique index) and status 'sent' (message WAS delivered).
  const [{ error: aiMsgErr }] = await Promise.all([
    welcomeImageSavedToDB
      ? Promise.resolve({ error: null })
      : supabaseAdmin.from('messages').insert({
          tenant_id: tenant.id,
          conversation_id: conversation.id,
          direction: 'outbound',
          content: aiResponse.reply,
          message_type: buttonsSentSuccessfully ? 'interactive' : 'text',
          channel: 'whatsapp',
          sender_id: null,
          status: (metaMsgId || welcomeImageSentToMeta) ? 'sent' : 'failed',
          ai_generated: true,
          ai_latency_ms: aiLatencyMs,
          wa_message_id: metaMsgId, // null when image sent but its DB insert failed
          error_message: sendFailureMsg,
          ...(buttonsSentSuccessfully ? {
            metadata: {
              interactive_type: 'button',
              buttons: aiResponse.buttons
            }
          } : {})
        }),
    supabaseAdmin.rpc('update_conversation_after_ai', {
      p_conv_id:             conversation.id,
      p_context_delta:       contextDelta,
      p_booking_state_delta: bookingStateDelta,
      p_booking_state_reset: isBookingReset,
      p_current_step:        aiResponse.nextStep,
      p_last_message_at:     new Date().toISOString(),
      p_escalated:           aiResponse.shouldEscalate,
      p_escalated_at:        aiResponse.shouldEscalate ? new Date().toISOString() : null,
      p_escalation_reason:   aiResponse.escalationReason || null,
    }),
  ]);

  if (aiMsgErr) {
    console.error('❌ Meta: failed to save AI outbound message:', aiMsgErr.message);
  }

  // 17b. Notify staff on WhatsApp when AI decides to escalate this conversation.
  // Uses the tenant's own custom alert template (set in Settings → Staff & Alerts).
  // Falls back to the platform default if not configured.
  // Fully multi-tenant: each client's staff only receives their own alerts,
  // sent from their own WhatsApp number using their own token. Safe for 1500+ tenants.
  if (aiResponse.shouldEscalate && tenant.escalation_enabled !== false) {
    const leadName = sanitizeName(lead?.name) || cleanPhone;
    const reason   = aiResponse.escalationReason || 'Customer requested human assistance';
    const preview  = msg.text ? msg.text.slice(0, 200) : '[media message]';

    const eventResult = await triggerEscalationAlert({
      tenantId: tenant.id,
      conversationId: conversation.id,
      leadId: lead?.id ?? null,
      customerPhone: cleanPhone,
      customerName: leadName,
      reason,
      lastMessage: preview,
    });
    console.log(`🚨 [${tenant.business_name}] Escalation fired for ${leadName} — waStatus=${eventResult.waStatus}`);

    // ── Cancellation-specific alert — richer than the generic escalation ping ──
    // Fires only when the AI classified the intent as 'cancel' AND there is a
    // known booking on record. Gives staff the full booking detail so they can
    // action it immediately without opening the dashboard.
    if (aiResponse.intent === 'cancel' && existingBookingRow) {
      const eb = existingBookingRow as any;
      const cancelAlert =
        `🚫 *CANCELLATION REQUEST — ${tenant.business_name || 'Your Restaurant'}*\n\n` +
        `👤 ${leadName}\n` +
        `📞 +${cleanPhone}\n` +
        `🆔 ${eb.reservation_id || 'N/A'}\n` +
        `📅 ${eb.booking_date || 'N/A'}\n` +
        `⏰ ${eb.slot_time || 'N/A'}\n` +
        `👥 ${eb.party_size || '?'} guest${(eb.party_size || 1) > 1 ? 's' : ''}\n\n` +
        `Please confirm cancellation via Live Chat: https://ariesai.in/dashboard/chat`;
      sendBusinessEvent({
        tenantId: tenant.id,
        eventType: 'reservation_update',
        title: `Cancellation request — ${leadName}`,
        body: cancelAlert,
        variables: {
          customer_name: leadName, customer_phone: cleanPhone,
          reservation_id: eb.reservation_id || '', business_name: tenant.business_name || '',
        },
        conversationId: conversation.id,
        leadId: lead?.id ?? null,
      }).catch(e => console.error('❌ Cancellation alert failed:', (e as Error).message));
      console.log(`🚫 [${tenant.business_name}] Cancellation alert sent for reservation ${eb.reservation_id}`);
    }

    triggerAutomations({
      tenantId: tenant.id, event: 'escalation_triggered', leadId: lead?.id,
      conversationId: conversation.id, phone: cleanPhone,
      variables: { customer_name: leadName, business_name: tenant.business_name || '' },
    }).catch(e => console.error('Automations (escalation_triggered):', e.message));
  }

  // 18. Schedule follow-ups — runs on every message, resetting the 30-min timer.
  // cancelLeadFollowUps (above, step 4) already cancelled the previous pending
  // rows, so this always represents "30 min from the lead's most recent message."
  if (lead?.id) {
    const now = Date.now();
    const followUpConfigs = [
      { enabled: tenant.followup_30min, type: '30min',  delayMs: 30 * 60 * 1000 },
      { enabled: tenant.followup_3hr,   type: '3hr',    delayMs: 3 * 60 * 60 * 1000 },
      { enabled: tenant.followup_24hr,  type: '24hr',   delayMs: 24 * 60 * 60 * 1000 },
      { enabled: tenant.followup_7day,  type: '7day',   delayMs: 7 * 24 * 60 * 60 * 1000 },
    ];

    const followUpsToInsert = followUpConfigs
      .filter(c => c.enabled)
      .map(c => ({
        id:              randomUUID(),
        tenant_id:       tenant.id,
        lead_id:         lead!.id,
        conversation_id: conversation.id,
        follow_up_type:  c.type,
        scheduled_at:    new Date(now + c.delayMs).toISOString(),
        message:         null,
        ai_generated:    true,
        status:          'pending',
      }));

    if (followUpsToInsert.length > 0) {
      // Bulk insert — ON CONFLICT DO NOTHING prevents duplication on retry
      try {
        await supabaseAdmin.from('follow_ups')
          .upsert(followUpsToInsert, { onConflict: 'id', ignoreDuplicates: true });
      } catch (e: any) {
        console.error('⏰ Failed to schedule follow-ups:', e?.message || e);
      }
      console.log(`⏰ Scheduled ${followUpsToInsert.length} follow-up(s) for lead ${lead.id}`);

      // Register each with the engine (now actually writes to DB if not already there)
      for (const fu of followUpsToInsert) {
        const config = followUpConfigs.find(c => c.type === fu.follow_up_type)!;
        scheduleFollowUp({
          followUpId:      fu.id,
          tenantId:        tenant.id,
          leadId:          lead!.id,
          conversationId:  conversation.id,
          followUpType:    fu.follow_up_type,
          message:         null,
          leadPhone:       cleanPhone,
          // Empty when we have no self-provided name — downstream falls back to
          // a neutral "there" rather than echoing a wrong/emoji profile name.
          leadName:        sanitizeName(lead?.name) || '',
          delayMs:         config.delayMs,
        }).catch(() => {});
      }
    }
  }

  // 18b. Update Lead Score — cumulative, deterministic, explainable, industry-aware
  if (lead?.id) {
    try {
      // Resolve industry profile from business_profiles (non-blocking parallel fetch)
      const { data: bizProfile } = await supabaseAdmin
        .from('business_profiles')
        .select('industry')
        .eq('tenant_id', tenant.id)
        .maybeSingle();

      const industryProfile = normalizeIndustry(bizProfile?.industry);

      const scoringResult = calculateLeadScore({
        userMessage: msg.text,
        aiResponse,
        conversation: {
          message_count: conversation.message_count ?? 0,
          created_at:    conversation.created_at,
        },
        lead: {
          lead_score:       (lead.lead_score as number) ?? 0,
          lead_status:      lead.lead_status as string,
          manual_status:    (lead as any).manual_status ?? null,
          buying_signals:   (lead as any).buying_signals  ?? [],
          negative_signals: (lead as any).negative_signals ?? [],
          manual_override:  (lead as any).manual_override ?? false,
          manual_stage:     (lead as any).manual_stage ?? null,
          tags:             (lead as any).tags ?? [],
          last_activity_at: (lead as any).last_activity_at ?? null,
        },
        industryProfile,
      });

      const hasScoreChange = scoringResult.score_delta !== 0;
      const hasStatusChange = scoringResult.status_changed;

      if (hasScoreChange || hasStatusChange) {
        await supabaseAdmin
          .from('leads')
          .update({
            lead_score:        scoringResult.lead_score,
            lead_status:       scoringResult.lead_status,
            auto_status:       scoringResult.auto_status,
            buying_signals:    scoringResult.all_buying_signals,
            negative_signals:  scoringResult.all_negative_signals,
            score_breakdown:   scoringResult.score_breakdown,
            scoring_reasoning: scoringResult.scoring_reasoning,
            last_activity_at:  new Date().toISOString(),
          })
          .eq('id', lead.id);

        console.log(`🎯 Lead ${lead.id} score: ${lead.lead_score}→${scoringResult.lead_score} (${scoringResult.lead_status}) delta=${scoringResult.score_delta} rule=${scoringResult.rule_score_delta} ai=${scoringResult.ai_score_delta} aiIgnored=${scoringResult.ai_ignored}`);

        // Log signal events (async, non-blocking)
        if (scoringResult.new_signals.length > 0) {
          logScoringEvents(
            tenant.id, lead.id, scoringResult, 'whatsapp',
            conversation.id, msg.messageId,
          ).catch(() => {});
        }

        // Log status transition
        if (hasStatusChange) {
          logStatusChange({
            tenantId:   tenant.id,
            leadId:     lead.id,
            fromStatus: scoringResult.prev_status,
            toStatus:   scoringResult.lead_status,
            trigger:    'scoring',
            reason:     scoringResult.scoring_reasoning.slice(0, 500),
          }).catch(() => {});
        }
      } else {
        // Always update last_activity_at even when score doesn't change
        supabaseAdmin
          .from('leads')
          .update({ last_activity_at: new Date().toISOString() })
          .eq('id', lead.id)
          .then(() => {}, () => {});
      }
    } catch (err) {
      console.error('Lead scoring error (non-fatal):', err);
    }
  }

  // 18c. Enqueue AI analysis job — non-blocking, returns 200 immediately.
  // The Vercel Cron at /api/cron/ai-scoring picks this up within ~2 minutes.
  if (lead?.id && conversation?.id) {
    try {
      const costDecision = shouldRunAIAnalysis(msg.text ?? '', {
        conversationHashChanged: true, // new message always invalidates prior hash
        messageCount:  conversation.message_count ?? 0,
        aiEnabled:     true,
      });
      if (costDecision.shouldRunAI) {
        supabaseAdmin.from('ai_jobs').upsert({
          tenant_id:        tenant.id,
          lead_id:          lead.id,
          conversation_id:  conversation.id,
          status:           'pending',
          priority:         costDecision.priority ?? 5,
          enqueued_at:      new Date().toISOString(),
          idempotency_key:  msg.messageId,
        }, { onConflict: 'idempotency_key', ignoreDuplicates: true }).then(() => {}, () => {});
      }
    } catch {
      // non-fatal — AI queue failure never blocks the webhook
    }
  }

  // 19. Auto-Save AI Booking to Database & Google Sheets
  const updatedContext = { ...context, ...contextDelta };
  const contextObj = updatedContext as Record<string, any>;
  const bookingDateRaw = contextObj.date || contextObj.booking_date;
  const bookingTimeRaw = contextObj.time || contextObj.booking_time;
  const bookingGuestsRaw = contextObj.guestCount || contextObj.party_size;
  const customerPhone = contextObj.phone || cleanPhone; // use context phone if captured, else WhatsApp number

  // Detect booking confirmation using structured AI fields ONLY.
  // Previously this also matched reply text (fragile — "table for" in any message
  // would trigger a DB write). Now we rely solely on the AI's structured output.
  const hasConfirmSignal =
    aiResponse.intent === 'confirm' ||
    aiResponse.nextStep === 'completed' ||
    aiResponse.nextStep === 'confirmation';

  const hasBookingData = !!(bookingDateRaw && bookingTimeRaw && bookingGuestsRaw);
  const alreadySaved = !!contextObj.booking_saved;

  console.log(`📋 [BOOKING CHECK] signal=${hasConfirmSignal} data=${hasBookingData} saved=${alreadySaved} date="${bookingDateRaw}" time="${bookingTimeRaw}" guests="${bookingGuestsRaw}"`);

  const isAIConfirmBooking = hasConfirmSignal && hasBookingData && !alreadySaved;

  if (isAIConfirmBooking) {
    try {
      console.log(`🤖 [AI AUTO-BOOK] Saving booking for tenant ${tenant.business_name || tenant.id}...`);
      
      const shortCode = tenant.short_code || 'RES';
      const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const seq = Math.floor(Math.random() * 9000) + 1000;
      const reservationId = `${shortCode}-${dateStr}-${seq}`;
      
      const guestCount = parseInt(String(bookingGuestsRaw)) || 2;
      const customerName = sanitizeName(contextObj.name) || sanitizeName(lead?.name) || 'Customer';
      
      // Use AI extractedData fields directly — the AI already handled language,
      // Hindi dates, ambiguous formats, "kal", "tonight", etc. far better than
      // the custom regex parseDatetime() which only understood English.
      // Fall back to parseDatetime only if AI gave us raw unparsed strings.
      let bookingDate: string;
      let slotTime: string;
      const aiDate = aiResponse.extractedData?.date || '';
      const aiTime = aiResponse.extractedData?.time || '';
      if (aiDate && /^\d{4}-\d{2}-\d{2}$/.test(aiDate)) {
        // AI gave us ISO date directly
        bookingDate = aiDate;
      } else {
        const parsed = parseDatetime(`${bookingDateRaw} ${bookingTimeRaw}`);
        bookingDate = parsed.bookingDate;
      }
      if (aiTime && /^\d{2}:\d{2}/.test(aiTime)) {
        slotTime = aiTime.slice(0, 8).padEnd(8, ':00');
      } else {
        const parsed = parseDatetime(`${bookingDateRaw} ${bookingTimeRaw}`);
        slotTime = parsed.slotTime;
      }
      console.log(`   ↳ Date/time: date=${bookingDate} time=${slotTime} (ai_date="${aiDate}" ai_time="${aiTime}")`);
      console.log(`   ↳ Customer: ${customerName} | Phone: ${customerPhone} | Guests: ${guestCount}`);

      // ── Booking commitment fee: generate Razorpay link if configured ──────
      const feePerPerson = Number((tenant as any).booking_fee_per_person) || 0;
      const feeRupees    = feePerPerson > 0 ? feePerPerson * guestCount : 0;
      let paymentLink: { id: string; short_url: string } | null = null;
      if (feeRupees > 0) {
        try {
          paymentLink = await createBookingPaymentLink(
            tenant.id,
            { name: customerName, phone: customerPhone },
            feeRupees,
            `Booking fee for ${guestCount} guest(s) at ${(tenant as any).business_name || 'restaurant'} — ${reservationId}`,
            reservationId
          );
          console.log(`   💳 Razorpay link created: ${paymentLink?.short_url}`);
        } catch (rzErr: any) {
          console.error('   ❌ Razorpay link creation failed:', rzErr.message);
        }
      }
      const isPrepaid    = !!paymentLink;
      const payStatus    = isPrepaid ? 'pending' : 'paid';
      const payAmount    = isPrepaid ? Math.round(feeRupees * 100) : 0; // paise

      const bookingPayload = {
        reservation_id: reservationId,
        customer_name: customerName,
        customer_phone: customerPhone,
        party_size: guestCount,
        slot_time: slotTime,
        booking_date: bookingDate,
        booking_status: 'confirmed',
        payment_status: payStatus,
        payment_amount: payAmount, // paise — Sheets renders as ₹
        created_at: new Date().toISOString(),
        special_request: contextObj.specialRequests || '',
      };

      // NOTE: Google Sheets sync moved to AFTER the booking is actually saved +
      // a table is assigned (see the success branch below). Writing it here meant
      // full-slot/aborted or failed bookings still created phantom Sheet rows.

      // 2. Find best matching slot by time — pick the slot whose slot_time is
      //    closest to the requested slotTime. Fall back to creating a default.
      const { data: allSlots } = await supabaseAdmin
        .from('restaurant_slots')
        .select('id, slot_time, total_capacity')
        .eq('restaurant_id', tenant.id)
        .eq('is_active', true)
        .order('slot_time', { ascending: true });

      let slotId: string | null = null;
      let chosenSlot: { id: string; slot_time: string; total_capacity: number } | null = null;

      if (allSlots && allSlots.length > 0) {
        // Find the slot whose time is closest to the requested slotTime
        const [reqH, reqM] = slotTime.split(':').map(Number);
        const reqMins = reqH * 60 + reqM;
        let minDiff = Infinity;
        for (const s of allSlots as Array<{ id: string; slot_time: string; total_capacity: number }>) {
          const [sH, sM] = s.slot_time.split(':').map(Number);
          const diff = Math.abs(sH * 60 + sM - reqMins);
          if (diff < minDiff) { minDiff = diff; chosenSlot = s; slotId = s.id; }
        }
      }

      if (!slotId) {
        // No slots configured — create a sensible default for this tenant
        const { data: newSlot } = await supabaseAdmin
          .from('restaurant_slots')
          .insert({
            restaurant_id: tenant.id,
            slot_time: slotTime || '19:30:00',
            day_type: 'both',
            total_capacity: 50,
            is_active: true
          })
          .select()
          .single();
        if (newSlot) {
          slotId = newSlot.id;
          chosenSlot = newSlot as { id: string; slot_time: string; total_capacity: number };
        }
      }

      let bookingWritten = false; // true only when the DB row was actually inserted
      let assignedTableName: string | null = null; // captured for the staff alert

      if (!slotId || !chosenSlot) {
        console.error('❌ AI Auto-Book: could not resolve a slot for this tenant');
        // Skip DB write — booking will be retried on next message
      } else {
        // ── CAPACITY CHECK — prevents double-booking ─────────────────────────
        // Calls the check_seat_availability RPC which uses FOR SHARE lock to
        // prevent concurrent bookings exceeding capacity.
        const { data: availData, error: availErr } = await supabaseAdmin
          .rpc('check_seat_availability', {
            p_slot_id:      slotId,
            p_booking_date: bookingDate,
            p_party_size:   guestCount,
          });

        const avail = availData as { available: boolean; remaining_seats: number; error?: string } | null;

        if (availErr || !avail) {
          console.error('❌ AI Auto-Book: capacity check failed:', availErr?.message);
          // Fail safe — abort booking rather than risk overbooking
        } else if (!avail.available) {
          // ── SLOT FULL — tell the customer and suggest alternatives ─────────
          console.warn(`⚠️ AI Auto-Book: slot full (${avail.remaining_seats} seats left, need ${guestCount})`);

          // Query other available slots for this date so we can suggest them
          const { data: altSlots } = await supabaseAdmin
            .rpc('check_seat_availability', {
              p_slot_id:      slotId,
              p_booking_date: bookingDate,
              p_party_size:   guestCount,
            });
          void altSlots; // used for future alternative-slot suggestions

          // Find all slots with availability for this date
          const { data: slotsForDate } = await supabaseAdmin
            .from('restaurant_slots')
            .select('id, slot_time')
            .eq('restaurant_id', tenant.id)
            .eq('is_active', true);

          // Check all alternative slots in PARALLEL — eliminates waterfall of sequential RPC calls
          const otherSlots = ((slotsForDate || []) as Array<{ id: string; slot_time: string }>).filter(s => s.id !== slotId);
          const altResults = await Promise.all(
            otherSlots.map(async (s) => {
              const { data: altAvail } = await supabaseAdmin.rpc('check_seat_availability', {
                p_slot_id:      s.id,
                p_booking_date: bookingDate,
                p_party_size:   guestCount,
              });
              return { slot: s, available: (altAvail as { available: boolean } | null)?.available ?? false };
            })
          );
          const availableAlternatives: string[] = altResults
            .filter(r => r.available)
            .map(r => {
              const [h, m] = r.slot.slot_time.split(':');
              const hr = parseInt(h);
              const ampm = hr >= 12 ? 'PM' : 'AM';
              const hr12 = hr > 12 ? hr - 12 : hr;
              return `${hr12}:${m} ${ampm}`;
            });

          // Send "fully booked" message with alternatives
          const waPhoneId = tenant.wa_phone_number_id as string;
          if (decryptedAccessToken && waPhoneId) {
            const altText = availableAlternatives.length > 0
              ? `\n\nAlternative slots available: ${availableAlternatives.slice(0, 3).join(', ')}`
              : '\n\nPlease contact us for availability on another date.';
            const fullMsg = `Sorry ${customerName}, our ${slotTime.slice(0,5)} slot on ${bookingDate} is fully booked (${avail.remaining_seats} seats left).${altText}\n\nWould you like to book one of these instead?`;
            await sendTextMessage(decryptedAccessToken, waPhoneId, cleanPhone, fullMsg).catch(() => {});
            // Log as outbound message
            try {
              await supabaseAdmin.from('messages').insert({
                tenant_id:        tenant.id,
                conversation_id:  conversation.id,
                direction:        'outbound',
                content:          fullMsg,
                message_type:     'text',
                channel:          'whatsapp',
                status:           'sent',
                ai_generated:     false,
              });
            } catch (err) {
              // Ignore insert error
            }
          }
          // Clear booking context so customer can choose alternative
          contextObj.booking_saved   = false;
          contextObj.date            = null;
          contextObj.time            = null;
          contextObj.booking_date    = null;
          contextObj.booking_time    = null;
          await supabaseAdmin
            .from('conversations')
            .update({ context: contextObj })
            .eq('id', conversation.id);
          // Abort — do NOT fall through to Sheets / DB insert
        } else {
          // ── CAPACITY AVAILABLE — proceed with booking ─────────────────────
          console.log(`   ✅ Capacity OK: ${avail.remaining_seats} seats remaining after this booking`);

          const { data: newBooking, error: dbInsertErr } = await supabaseAdmin.from('restaurant_bookings').insert({
            restaurant_id:    tenant.id,
            slot_id:          slotId,
            booking_date:     bookingDate,
            customer_name:    customerName,
            customer_phone:   customerPhone,
            party_size:       guestCount,
            payment_amount:   payAmount,
            payment_status:   payStatus,
            booking_status:   'confirmed',
            reservation_id:   reservationId,
            source:           'ai_whatsapp',
            ...(contextObj.specialRequests && { special_request: String(contextObj.specialRequests) }),
            ...(paymentLink && { payment_link_url: paymentLink.short_url, payment_link_id: paymentLink.id }),
          }).select('id').single();
          if (dbInsertErr) {
            console.error('❌ AI Auto-Book DB save failed:', dbInsertErr.message);
          } else {
            bookingWritten = true;
            console.log(`   ✅ Saved to restaurant_bookings (ID: ${reservationId}, payment: ${payStatus}).`);

            // Auto-assign a physical table
            const slotTimeDisplay = slotTime.slice(0, 5);
            const { data: tableResult } = await supabaseAdmin.rpc('assign_best_table', {
              p_restaurant_id:    tenant.id,
              p_party_size:       guestCount,
              p_booking_id:       newBooking.id,
              p_guest_name:       customerName,
              p_guest_phone:      customerPhone,
              p_reservation_time: slotTimeDisplay,
              p_notes:            contextObj.specialRequests ? String(contextObj.specialRequests) : null,
              p_status:           'reserved',
            });
            const assignInfo = tableResult as { assigned: boolean; table_name?: string } | null;
            if (assignInfo?.assigned) {
              assignedTableName = assignInfo.table_name ?? null;
              console.log(`   🪑 Auto-assigned table ${assignInfo.table_name} for ${guestCount} guests`);
            } else {
              console.log(`   ⚠️ No available table for ${guestCount} guests — booking saved without table assignment`);
            }

            // Sync to Google Sheets ONLY now that the booking is persisted — and
            // include the assigned table. Non-blocking so the WhatsApp reply isn't delayed.
            appendBookingRow(tenant.id, { ...bookingPayload, table_name: assignInfo?.table_name })
              .then(() => console.log(`   ✅ Google Sheets booking row saved (table: ${assignInfo?.table_name ?? '—'}).`))
              .catch((sheetsErr: any) => console.error(`   ❌ Google Sheets booking save FAILED: ${sheetsErr.message}`));
          }
        }
      }

      // 2b. Only run post-booking steps when the booking was actually saved
      if (!bookingWritten) {
        console.log(`   ℹ️ Booking not written (capacity issue or slot error) — skipping post-booking steps`);
      }

      if (bookingWritten && isPrepaid && paymentLink) {
        const waPhoneId  = (tenant as any).wa_phone_number_id as string;
        if (decryptedAccessToken && waPhoneId) {
          const payMsg = `🎉 Almost done, ${customerName}!\n\nTo confirm your table for ${guestCount} guest${guestCount !== 1 ? 's' : ''} on ${bookingDate}, please pay the ₹${feeRupees} booking fee:\n\n💳 ${paymentLink.short_url}\n\nReservation ID: ${reservationId}`;
          sendTextMessage(decryptedAccessToken, waPhoneId, customerPhone, payMsg).catch(e =>
            console.error('❌ Failed to send payment link WA message:', (e as Error).message)
          );
        }
        // Also fire integrations (Pabbly / Calendar) for payment_requested
        fireIntegrations({
          type: 'payment_requested',
          tenantId: tenant.id,
          lead: { name: customerName, phone: customerPhone },
          amount: feeRupees,
          description: `Booking ${reservationId}`,
        }).catch(() => {});
      } else if (bookingWritten) {
        // Free booking confirmed — fire booking_confirmed integrations
        fireIntegrations({
          type: 'booking_confirmed',
          tenantId: tenant.id,
          lead: { name: customerName, phone: customerPhone },
          details: { reservation_id: reservationId, party_size: String(guestCount), date: bookingDate, time: slotTime },
        }).catch(() => {});
      }

      // Human-friendly date ("Sat, 28 Jun 2026") and 12-hour time ("7:30 PM")
      // Hoisted above both if-blocks so automationVars can also use them.
      const prettyDate = (() => {
        const d = new Date(`${bookingDate}T00:00:00`);
        return isNaN(d.getTime())
          ? bookingDate
          : d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
      })();
      const prettyTime = (() => {
        const [h, m] = slotTime.split(':');
        const hr = parseInt(h, 10);
        if (isNaN(hr)) return slotTime.slice(0, 5);
        const ampm = hr >= 12 ? 'PM' : 'AM';
        const hr12 = hr % 12 === 0 ? 12 : hr % 12;
        return `${hr12}:${m} ${ampm}`;
      })();
      const guestLabel = `${guestCount} guest${guestCount !== 1 ? 's' : ''}`;
      const businessName = (tenant as any).business_name || 'us';

      // ── Notify staff + send the customer a clean confirmation (every booking) ──
      if (bookingWritten) {

        // 1. Staff/manager alert — fires for EVERY confirmed booking.
        const DEFAULT_BOOKING_ALERT_TEMPLATE =
          `🔔 *NEW BOOKING — {{business_name}}*\n\n` +
          `👤 {{customer_name}}\n` +
          `📞 {{customer_phone}}\n` +
          `👥 {{guest_count}}\n` +
          `📅 {{date}}\n` +
          `⏰ {{time}}\n` +
          `{{table}}` +
          `{{special_requests}}` +
          `🆔 {{reservation_id}}`;

        const bookingAlertVars: Record<string, string> = {
          customer_name:    customerName || 'Guest',
          customer_phone:   customerPhone,
          guest_count:      guestLabel,
          date:             prettyDate,
          time:             prettyTime,
          table:            assignedTableName ? `🪑 Table ${assignedTableName}\n` : '',
          special_requests: contextObj.specialRequests ? `📝 ${String(contextObj.specialRequests)}\n` : '',
          reservation_id:   reservationId,
          business_name:    (tenant as any).business_name || 'us',
        };

        const rawBookingTemplate = (tenant as any).booking_alert_template?.trim() || DEFAULT_BOOKING_ALERT_TEMPLATE;
        const staffAlert = rawBookingTemplate.replace(/\{\{(\w+)\}\}/g, (_: string, key: string) => bookingAlertVars[key] ?? '');
        sendBusinessEvent({
          tenantId: tenant.id,
          eventType: 'booking_confirmation',
          title: `New booking — ${customerName || 'Guest'}`,
          body: staffAlert,
          variables: bookingAlertVars,
          conversationId: conversation.id,
          leadId: lead?.id ?? null,
        })
          .then(r => console.log(`   📨 Staff booking alert — waStatus=${r.waStatus}`))
          .catch(e => console.error('   ❌ Staff booking alert failed:', (e as Error).message));

        // Email alert — reliable fallback (no Meta 24-hour window restriction)
        const staffEmail = (tenant as any).staff_email?.trim();
        if (staffEmail) {
          sendBookingAlertEmail({
            staffEmail,
            businessName:    (tenant as any).business_name || 'Your Business',
            customerName:    customerName || 'Guest',
            customerPhone,
            guestCount:      guestLabel,
            date:            prettyDate,
            time:            prettyTime,
            tableName:       assignedTableName,
            specialRequests: contextObj.specialRequests ? String(contextObj.specialRequests) : null,
            reservationId,
          }).catch(e => console.error('   ❌ Booking alert email failed:', (e as Error).message));
        }

        // 2. Customer confirmation card with the reservation ID. Prepaid bookings
        //    already receive the payment message with the ID, so only send this for
        //    free bookings to avoid duplicate messages.
        if (!isPrepaid && decryptedAccessToken && tenant.wa_phone_number_id) {
          const confirmCard =
            `✅ *Booking Confirmed!*\n\n` +
            `Thank you ${customerName}, we can't wait to host you at ${businessName}! 🎉\n\n` +
            `👥 ${guestLabel}\n` +
            `📅 ${prettyDate}\n` +
            `⏰ ${prettyTime}\n` +
            (assignedTableName ? `🪑 Table ${assignedTableName}\n` : '') +
            `🆔 Reservation ID: ${reservationId}\n\n` +
            `See you soon! ✨`;
          sendTextMessage(decryptedAccessToken, tenant.wa_phone_number_id as string, customerPhone, confirmCard)
            .then(() =>
              supabaseAdmin.from('messages').insert({
                tenant_id:       tenant.id,
                conversation_id: conversation.id,
                direction:       'outbound',
                content:         confirmCard,
                message_type:    'text',
                channel:         'whatsapp',
                status:          'sent',
                ai_generated:    false,
              }).then(() => {}, () => {})
            )
            .catch(e => console.error('   ❌ Customer confirmation card failed:', (e as Error).message));
        }
      }

      if (bookingWritten && lead) {
        const automationVars = resolveBookingVariables({
          customerName, customerPhone, guestCount, bookingDate, slotTime,
          reservationId, tableName: assignedTableName,
          specialRequests: contextObj.specialRequests ? String(contextObj.specialRequests) : null,
        }, tenant);

        triggerAutomations({
          tenantId: tenant.id, event: 'booking_confirmed', leadId: lead.id,
          conversationId: conversation.id, phone: customerPhone,
          variables: automationVars,
        }).catch(e => console.error('Automations (booking_confirmed):', e.message));

        const bookingAtUtc = zonedDateTimeToUtc(bookingDate, slotTime, (tenant as any).timezone || 'Asia/Kolkata');
        if (bookingAtUtc) {
          triggerAutomations({
            tenantId: tenant.id, event: 'booking_reminder', leadId: lead.id,
            conversationId: conversation.id, phone: customerPhone,
            eventAt: bookingAtUtc.toISOString(),
            variables: automationVars,
          }).catch(e => console.error('Automations (booking_reminder):', e.message));
        }
      }

      // 3. Mark booking_saved ONLY when the row was actually written to DB
      if (bookingWritten) {
        contextObj.booking_saved = true;
        contextObj.booking_reservation_id = reservationId;
        await supabaseAdmin
          .from('conversations')
          .update({ context: contextObj })
          .eq('id', conversation.id);
        console.log(`   ✅ Conversation context marked booking_saved=true.`);

        // CTWA: mark the campaign lead as having made a booking
        if (isFromAd) {
          import('@/lib/meta-ads/attribution').then(({ markLeadBooking }) => {
            markLeadBooking(tenant.id, cleanPhone, {
              reservation_id: reservationId,
              booking_date: bookingDate,
              slot_time: slotTime,
            }).catch(() => {});
          }).catch(() => {});
        }

        // B2: increment visit count for repeat-visitor recognition
        if (lead?.id) {
          try {
            await supabaseAdmin
              .from('leads')
              .update({
                visit_count: ((lead.visit_count as number) ?? 0) + 1,
                last_visit_date: bookingDate,
              })
              .eq('id', lead.id);
          } catch (e: any) {
            console.error('Failed to increment visit_count:', e?.message || e);
          }
        }
      }

    } catch (autoBookErr: any) {
      console.error('❌ AI Auto-Book error:', autoBookErr.message);
    }
  } else if (!alreadySaved && hasBookingData) {
    console.log(`📋 [BOOKING CHECK] Data present but no confirmation signal yet — waiting for explicit confirmation.`);
  }

  console.log(`✅ Meta: processed message from ${cleanPhone}, AI intent: ${aiResponse.intent}`);

  // H4: the queue is now drained every minute by pg_cron (migration 20260625).
  // Draining inline on every inbound webhook added the claim/recovery/select
  // load to the hot path for no benefit, so the piggyback was removed.
}


// ── Message Status Update Parser ──
async function handleStatusUpdate(msg: ParsedMetaMessage) {
  console.log('📬 Meta Webhook STATUS RAW:', JSON.stringify(msg).slice(0, 800));

  if (!msg.messageId || !msg.status) return;

  const statusMap: Record<string, string> = {
    sent: 'sent',
    delivered: 'delivered',
    read: 'read',
    failed: 'failed',
  };

  const mappedStatus = statusMap[msg.status] || msg.status;

  // Resolve tenant from the phone number ID — ensures status updates are scoped per tenant.
  let tenantIdForStatus: string | null = null;
  if (msg.appPhoneId) {
    const { data: tenantRow } = await supabaseAdmin
      .from('tenants')
      .select('id')
      .eq('wa_phone_number_id', msg.appPhoneId)
      .maybeSingle();
    tenantIdForStatus = tenantRow?.id ?? null;
  }

  const { data: currentMsg, error: fetchErr } = await supabaseAdmin
    .from('messages')
    .select('status, metadata')
    .eq('wa_message_id', msg.messageId)
    .maybeSingle();

  if (fetchErr) {
    console.error(`❌ Meta status update: failed to fetch current status: ${fetchErr.message}`);
    return;
  }

  if (!currentMsg) {
    // Not a chat message — may be a broadcast. Fall through to the broadcast reconciliation pipeline.
    console.log(`📬 Meta status update: "${msg.messageId}" not in messages table — checking broadcast_deliveries.`);
  } else {
    const currentStatus = currentMsg.status;

    // Monotonic ordering lives in @/lib/webhook/decisions (unit-tested)
    const allowUpdate = allowStatusUpdate(currentStatus, mappedStatus);

    if (!allowUpdate) {
      console.log(`📬 Meta status update ignored: ${msg.messageId} is already "${currentStatus}", new is "${mappedStatus}"`);
      return;
    }

    // resolveWebhookFailure (unit-tested) picks operator-friendly text over
    // Meta's raw error title for an inbox attachment, and clears its cached
    // provider_media_id so Retry re-uploads fresh instead of resending the
    // exact media ID Meta just rejected — see its doc comment.
    const mediaMeta = (currentMsg.metadata as { media?: ChatMediaMeta } | null)?.media;
    const failure = mappedStatus === 'failed'
      ? resolveWebhookFailure({ errorCode: msg.errorCode, errorReason: msg.errorReason, mediaMeta })
      : undefined;

    let updateQuery = supabaseAdmin
      .from('messages')
      .update({
        status: mappedStatus,
        ...(failure ? { error_message: failure.errorMessage } : {}),
        ...(failure?.failureReason ? { failure_reason: failure.failureReason } : {}),
        ...(failure?.mediaMeta ? { metadata: { ...(currentMsg.metadata as object), media: failure.mediaMeta } } : {}),
      })
      .eq('wa_message_id', msg.messageId);
    if (tenantIdForStatus) updateQuery = updateQuery.eq('tenant_id', tenantIdForStatus);
    const { data: updated, error } = await updateQuery.select('id');

    const failReason = mappedStatus === 'failed'
      ? ` reason="${msg.errorCode ?? ''} ${msg.errorReason ?? ''}".trim()`
      : '';

    if (error) {
      console.error(`❌ Meta status update DB error: ${error.message}`);
    } else if (!updated || updated.length === 0) {
      console.warn(`⚠️ Meta status update: No message matched wa_message_id="${msg.messageId}" (status=${mappedStatus}${failReason})`);
    } else {
      console.log(`📬 Meta status update success: ${msg.messageId} → ${mappedStatus}${failReason} (updated message ${updated[0].id})`);
    }
  }

  // ── Broadcast Delivery Reconciliation Pipeline ──
  try {
    // Capture WHY a broadcast message failed so the campaign "Why messages
    // failed" breakdown can categorize it (normalizeFailureReason in
    // campaign-insights.service). Without this, webhook-reported failures land
    // with a null reason and show up only as "Unknown error".
    const broadcastFailReason = mappedStatus === 'failed'
      ? (msg.errorReason || (msg.errorCode != null ? `Meta error ${msg.errorCode}` : 'Delivery failed'))
      : undefined;

    let deliveryQuery = supabaseAdmin
      .from('broadcast_deliveries')
      .update({
        status: mappedStatus,
        ...(mappedStatus === 'delivered' && { delivered_at: new Date().toISOString() }),
        ...(mappedStatus === 'read' && { read_at: new Date().toISOString() }),
        ...(broadcastFailReason ? { failed_reason: broadcastFailReason } : {})
      })
      .eq('message_id', msg.messageId);
    if (tenantIdForStatus) deliveryQuery = deliveryQuery.eq('tenant_id', tenantIdForStatus);
    const { data: updatedDelivery } = await deliveryQuery.select('campaign_id');

    if (updatedDelivery && updatedDelivery.length > 0) {
      const campaignId = updatedDelivery[0].campaign_id;
      const metricColMap: Record<string, string> = {
        delivered: 'delivered_count',
        read: 'read_count',
        failed: 'failed_count'
      };
      const colToIncrement = metricColMap[mappedStatus];
      if (colToIncrement) {
        await supabaseAdmin.rpc('increment_broadcast_analytics', {
          target_campaign_id: campaignId,
          col_name: colToIncrement
        });
      }
    }
  } catch (reconcileErr) {
    console.error('❌ Failed to reconcile broadcast deliveries:', reconcileErr);
  }

  // ── Sync to business_notifications recipients status ──
  try {
    const { data: notif, error: fetchNotifErr } = await supabaseAdmin
      .from('business_notifications')
      .select('id, wa_status, recipients')
      .contains('recipients', [{ wa_message_id: msg.messageId }])
      .maybeSingle();

    if (notif && !fetchNotifErr) {
      const recipients = (notif.recipients as any[]).map(r => {
        if (r.wa_message_id === msg.messageId) {
          return { ...r, status: mappedStatus };
        }
        return r;
      });
      
      const newStatus = summarizeStatus(recipients);

      await supabaseAdmin
        .from('business_notifications')
        .update({
          recipients,
          wa_status: newStatus,
          updated_at: new Date().toISOString()
        })
        .eq('id', notif.id);
      
      console.log(`📬 Synced Meta delivery report to business_notifications ${notif.id} status=${newStatus}`);
    }
  } catch (syncErr) {
    console.error('❌ Failed to sync status to business_notifications:', syncErr);
  }
}

// ── Inbound Reaction Processing ──
async function handleIncomingReaction(msg: ParsedMetaMessage) {
  if (!msg.reactedToMessageId || !msg.appPhoneId) {
    console.warn('⚠️ Meta Webhook: skipping reaction with missing identifiers');
    return;
  }

  // 1. Resolve Tenant by App Phone Number ID
  const tenant = await getTenantByPhoneNumberId(msg.appPhoneId);
  if (!tenant) {
    console.error(`❌ Meta Webhook reaction: no tenant found with wa_phone_number_id="${msg.appPhoneId}"`);
    return;
  }

  const emoji = msg.reactionEmoji || null;
  console.log(`👍 Meta Webhook reaction: updating message ${msg.reactedToMessageId} to ${emoji || 'no reaction'}`);

  const { data: updated, error } = await supabaseAdmin
    .from('messages')
    .update({ reaction: emoji })
    .eq('tenant_id', tenant.id)
    .eq('wa_message_id', msg.reactedToMessageId)
    .select('id, conversation_id');

  if (error) {
    console.error(`❌ Meta Webhook reaction update failed: ${error.message}`);
  } else if (!updated || updated.length === 0) {
    console.warn(`⚠️ Meta Webhook reaction: No message matched wa_message_id="${msg.reactedToMessageId}" in DB.`);
  } else {
    console.log(`👍 Meta Webhook reaction: successfully updated reaction for message ${updated[0].id}`);
    
    // Update conversation last_message_at for UI responsiveness (awaited —
    // void writes die on serverless freeze)
    await supabaseAdmin
      .from('conversations')
      .update({ last_message_at: new Date().toISOString() })
      .eq('id', updated[0].conversation_id);
  }
}

// ── Parse a free-form datetime string ────────────────────
function parseDatetime(raw: string): { bookingDate: string; slotTime: string } {
  const now = new Date();
  const utcTime = now.getTime() + (now.getTimezoneOffset() * 60 * 1000);
  const istTime = new Date(utcTime + (5.5 * 60 * 60 * 1000)); // IST offset

  let bookingDate = istTime.toISOString().slice(0, 10);
  let slotTime = '19:30:00';

  try {
    const s = raw.trim().toLowerCase();

    // Construct baseDate as a pure UTC date representing the IST day
    const baseDate = new Date(Date.UTC(
      istTime.getFullYear(),
      istTime.getMonth(),
      istTime.getDate()
    ));

    if (s.includes('tomorrow')) {
      baseDate.setUTCDate(baseDate.getUTCDate() + 1);
    } else if (s.includes('day after')) {
      baseDate.setUTCDate(baseDate.getUTCDate() + 2);
    } else if (s.includes('today')) {
      // keep baseDate as today
    } else {
      // Try to find DD MMM / MMM DD / YYYY-MM-DD patterns
      const isoMatch = raw.match(/(\d{4})-(\d{2})-(\d{2})/);
      if (isoMatch) {
        baseDate.setUTCFullYear(parseInt(isoMatch[1]), parseInt(isoMatch[2]) - 1, parseInt(isoMatch[3]));
      } else {
        const months: Record<string, number> = {
          jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11,
          january:0, february:1, march:2, april:3, june:5, july:6, august:7,
          september:8, october:9, november:10, december:11,
        };
        const monthKeys = Object.keys(months).sort((a,b) => b.length - a.length).join('|');
        const dayMonthMatch = raw.match(new RegExp(`(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthKeys})`, 'i'));
        const monDayMatch  = raw.match(new RegExp(`(${monthKeys})\\s+(\\d{1,2})(?:st|nd|rd|th)?`, 'i'));
        const matched = dayMonthMatch || monDayMatch;
        if (matched) {
          const [, a, b] = matched;
          const day = parseInt(dayMonthMatch ? a : b);
          const mon = months[(dayMonthMatch ? b : a).toLowerCase()];
          if (!isNaN(day) && mon !== undefined) {
            baseDate.setUTCFullYear(istTime.getFullYear(), mon, day);
            const todayStr = istTime.toISOString().slice(0, 10);
            if (baseDate.toISOString().slice(0, 10) < todayStr) {
              baseDate.setUTCFullYear(istTime.getFullYear() + 1);
            }
          }
        }
      }
    }
    bookingDate = baseDate.toISOString().slice(0, 10);

    // Time parsing
    const timeMatch = raw.match(/(\d{1,2})[:\.]?(\d{2})?\s*(am|pm)/i)
                   || raw.match(/(\d{2}):(\d{2})/);
    if (timeMatch) {
      let h = parseInt(timeMatch[1]);
      const m = parseInt(timeMatch[2] || '0');
      const meridiem = (timeMatch[3] || '').toLowerCase();
      if (meridiem === 'pm' && h < 12) h += 12;
      if (meridiem === 'am' && h === 12) h = 0;
      slotTime = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
    }
  } catch {
    // keep defaults
  }

  return { bookingDate, slotTime };
}
