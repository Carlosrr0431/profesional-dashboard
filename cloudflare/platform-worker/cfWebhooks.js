import {
  commissionAfterPayment,
  isPayperticApprovedStatus,
  payperticNotes,
} from '../../src/lib/cfWebhookPayments.js';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function nowIso() {
  return new Date().toISOString();
}

async function ensureInbox(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS cf_webhook_events (
      id TEXT PRIMARY KEY,
      source TEXT,
      external_id TEXT,
      payload TEXT,
      created_at TEXT
    )`,
  ).run();
}

async function storeEvent(env, source, externalId, payload) {
  await ensureInbox(env);
  await env.DB.prepare(
    `INSERT INTO cf_webhook_events (id, source, external_id, payload, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    source,
    externalId || null,
    JSON.stringify(payload).slice(0, 20000),
    nowIso(),
  ).run();
}

async function registerPaypertic(env, body) {
  const driverId = body?.metadata?.driver_id;
  const amount = Number(body?.final_amount);
  const payperticId = body?.id ? String(body.id) : null;
  const externalId = body?.external_transaction_id ? String(body.external_transaction_id) : null;
  if (!driverId) return json({ error: 'driver_id no encontrado en metadata' }, 400);
  if (!amount || amount <= 0) return json({ error: 'Monto inválido' }, 400);

  if (payperticId) {
    const existing = await env.DB.prepare(
      'SELECT id FROM commission_payments WHERE paypertic_id = ? LIMIT 1',
    ).bind(payperticId).first();
    if (existing?.id) {
      return json({ received: true, duplicated: true, payment_id: existing.id, supabase: false, vercel: false });
    }
  }

  const driver = await env.DB.prepare(
    'SELECT pending_commission FROM drivers WHERE id = ?',
  ).bind(driverId).first();
  if (!driver) return json({ error: 'Chofer no encontrado' }, 404);

  const paymentId = crypto.randomUUID();
  const now = nowIso();
  const pending = commissionAfterPayment({
    currentPending: driver.pending_commission,
    amount,
    resetPendingToZero: true,
  });
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO commission_payments (
        id, driver_id, amount, notes, created_at, payment_source, paypertic_id, external_transaction_id
      ) VALUES (?, ?, ?, ?, ?, 'paypertic', ?, ?)`,
    ).bind(paymentId, driverId, amount, payperticNotes(payperticId), now, payperticId, externalId),
    env.DB.prepare(
      `UPDATE drivers
       SET pending_commission = ?,
           last_commission_payment_at = ?,
           commission_debt_since_at = CASE WHEN ? = 0 THEN NULL ELSE commission_debt_since_at END,
           updated_at = ?
       WHERE id = ?`,
    ).bind(pending, now, pending, now, driverId),
  ]);

  const { results: pendingRows } = await env.DB.prepare(
    `SELECT id, commission_amount
     FROM commission_accumulation_log
     WHERE driver_id = ? AND status = 'pending'
     ORDER BY accumulated_at`,
  ).bind(driverId).all();
  let remaining = amount;
  const paidIds = [];
  for (const row of pendingRows || []) {
    if (remaining <= 0) break;
    const rowAmount = Number(row.commission_amount || 0);
    if (rowAmount <= 0) continue;
    paidIds.push(row.id);
    remaining = Number((remaining - rowAmount).toFixed(2));
  }
  if (paidIds.length) {
    const marks = paidIds.map(() => '?').join(', ');
    await env.DB.prepare(
      `UPDATE commission_accumulation_log SET status = 'paid' WHERE id IN (${marks})`,
    ).bind(...paidIds).run();
  }

  return json({
    received: true,
    payment_id: paymentId,
    pending_commission: pending,
    supabase: false,
    vercel: false,
    notified: false,
  });
}

function whatsappTexts(payload) {
  const messages = [];
  for (const entry of payload?.entry || []) {
    for (const change of entry?.changes || []) {
      const value = change?.value || {};
      const phoneNumber = value?.metadata?.display_phone_number || null;
      for (const message of value?.messages || []) {
        if (message?.type !== 'text' || !message?.text?.body) continue;
        messages.push({
          externalId: message.id ? String(message.id) : null,
          from: message.from ? String(message.from) : null,
          body: String(message.text.body).slice(0, 4000),
          line: phoneNumber,
        });
      }
    }
  }
  return messages;
}

async function storeWhatsapp(env, payload) {
  const texts = whatsappTexts(payload);
  let stored = 0;
  for (const message of texts) {
    if (!message.from) continue;
    const existing = message.externalId
      ? await env.DB.prepare(
        'SELECT id FROM whatsapp_messages WHERE external_message_id = ? LIMIT 1',
      ).bind(message.externalId).first()
      : null;
    if (existing?.id) continue;
    let conversation = await env.DB.prepare(
      'SELECT id FROM whatsapp_conversations WHERE phone = ? ORDER BY updated_at DESC LIMIT 1',
    ).bind(message.from).first();
    const now = nowIso();
    if (!conversation?.id) {
      const conversationId = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO whatsapp_conversations (id, phone, status, last_incoming_at, created_at, updated_at)
         VALUES (?, ?, 'open', ?, ?, ?)`,
      ).bind(conversationId, message.from, now, now, now).run();
      conversation = { id: conversationId };
    }
    await env.DB.prepare(
      `INSERT INTO whatsapp_messages (
        id, conversation_id, external_message_id, direction, message_type, content, raw_payload, created_at
      ) VALUES (?, ?, ?, 'inbound', 'text', ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      conversation.id,
      message.externalId,
      message.body,
      JSON.stringify({ line: message.line }).slice(0, 2000),
      now,
    ).run();
    stored += 1;
  }
  return stored;
}

export async function handleCloudflareHook(request, env) {
  const incoming = new URL(request.url);
  const path = incoming.pathname;
  if (request.method === 'GET' && (path === '/hooks/whatsapp' || path.startsWith('/hooks/whatsapp/'))) {
    const mode = incoming.searchParams.get('hub.mode');
    const challenge = incoming.searchParams.get('hub.challenge');
    const token = incoming.searchParams.get('hub.verify_token');
    if (mode === 'subscribe' && challenge && (!env.WHATSAPP_VERIFY_TOKEN || token === env.WHATSAPP_VERIFY_TOKEN)) {
      return new Response(challenge, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    return json({ ok: false, message: 'Verificación rechazada' }, 403);
  }
  if (request.method !== 'POST') return json({ ok: false, message: 'Método no permitido' }, 405);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({ error: 'Cuerpo inválido' }, 400);

  try {
    if (path === '/hooks/paypertic') {
      await storeEvent(env, 'paypertic', body.id ? String(body.id) : null, body);
      if (!isPayperticApprovedStatus(body)) {
        return json({ received: true, supabase: false, vercel: false });
      }
      return registerPaypertic(env, body);
    }
    if (path === '/hooks/whatsapp' || path.startsWith('/hooks/whatsapp/')) {
      await storeEvent(env, 'whatsapp', null, body);
      const stored = await storeWhatsapp(env, body);
      return json({
        received: true,
        stored,
        supabase: false,
        vercel: false,
        replied: false,
      });
    }
  } catch (error) {
    return json({
      ok: false,
      supabase: false,
      vercel: false,
      message: String(error?.message || 'No se pudo guardar el aviso').slice(0, 300),
    }, 500);
  }
  return json({ ok: false, message: 'Aviso no reconocido' }, 404);
}
