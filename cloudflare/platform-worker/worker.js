import { buildRestQuery } from './postgrest.js';
import { readCfOnlyQueues, runCfOnlyDispatch } from './cfOnlyDispatch.js';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function authorized(request, env) {
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return Boolean(env.PLATFORM_SECRET) && token === env.PLATFORM_SECRET;
}

function nowIso() {
  return new Date().toISOString();
}

async function recordJob(env, job, ok, message) {
  await env.DB.prepare(
    'INSERT INTO cf_job_runs (job, ok, message, created_at) VALUES (?, ?, ?, ?)',
  ).bind(job, ok ? 1 : 0, String(message || '').slice(0, 500), nowIso()).run();
}

async function recordFailure(env, area, operation, message, detail) {
  await env.DB.prepare(
    'INSERT INTO cf_failures (area, operation, message, detail, created_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(
    String(area || 'general').slice(0, 80),
    String(operation || 'unknown').slice(0, 80),
    String(message || 'Error').slice(0, 500),
    detail ? String(detail).slice(0, 2000) : null,
    nowIso(),
  ).run();
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      ctx.waitUntil(ensureSync(env).catch(() => {}));
      try {
        const row = await env.DB.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cf_failures'",
        ).first();
        return json({ ok: true, database: Boolean(row), project: 'profesional' });
      } catch (error) {
        return json({ ok: false, message: error.message || 'D1 no responde' }, 500);
      }
    }
    if (url.pathname.startsWith('/hooks/')) return forwardHook(request, env);
    const fileKey = fileKeyFromPath(url.pathname);
    if (fileKey && request.method === 'GET' && fileKey.startsWith('public/')) {
      return readFile(env, fileKey);
    }
    if (!authorized(request, env)) return json({ ok: false, message: 'No autorizado' }, 401);
    try {
      if (fileKey && request.method === 'GET') return readFile(env, fileKey);
      if (fileKey && request.method === 'PUT') return writeFile(request, env, fileKey);
      if (fileKey && request.method === 'DELETE') return removeFile(env, fileKey);
      if (request.method === 'GET' && url.pathname === '/failures') return listFailures(env);
      if (request.method === 'GET' && url.pathname === '/jobs') return listJobs(env);
      if (request.method === 'POST' && url.pathname === '/failures') return addFailure(request, env);
      if (request.method === 'POST' && url.pathname === '/relay') return relay(request, env);
      if (request.method === 'POST' && (url.pathname === '/cf/dispatch' || url.pathname === '/cf/queues')) {
        return cloudflareOnlyJob(url.pathname, env);
      }
      if (request.method === 'POST' && url.pathname === '/import') return importRows(request, env);
      if (request.method === 'POST' && url.pathname === '/mirror/trip') return mirrorTrip(request, env);
      if (request.method === 'POST' && url.pathname === '/mirror/driver') return mirrorDriver(request, env);
      return json({ ok: false, message: 'No encontrado' }, 404);
    } catch (error) {
      return json({ ok: false, message: error.message || 'Error de Cloudflare' }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runHeartbeat(env));
  },
};

const LIVE_PULLS = [
  ['drivers', 'drivers?select=*&limit=200', ['id']],
  ['driver_locations', 'driver_locations?select=*&limit=200', ['driver_id']],
  ['trips', 'trips?select=*&status=in.(queued,pending,accepted,going_to_pickup,in_progress,scheduled)&limit=300', ['id']],
  ['dispatch_queue', 'dispatch_queue?select=*&limit=200', ['trip_id']],
  ['whatsapp_conversations', 'whatsapp_conversations?select=*&limit=200', ['id']],
  ['whatsapp_messages', 'whatsapp_messages?select=*&order=created_at.desc&limit=80', ['id']],
  ['whatsapp_outbound_queue', 'whatsapp_outbound_queue?select=*&order=created_at.desc&limit=80', ['id']],
  ['sms_outbound_queue', 'sms_outbound_queue?select=*&order=created_at.desc&limit=40', ['id']],
];

const APP_CRONS = [
  ['/api/dispatch-worker', 'dispatch'],
  ['/api/Agente_IA', 'agente'],
  ['/api/sms-queue-worker', 'sms'],
];

async function forwardHook(request, env) {
  const base = String(env.APP_BASE_URL || '').replace(/\/$/, '');
  const incoming = new URL(request.url);
  let target = '';
  if (incoming.pathname === '/hooks/paypertic') target = `${base}/api/paypertic/webhook`;
  else if (incoming.pathname === '/hooks/whatsapp') target = `${base}/api/Agente_IA`;
  else if (incoming.pathname.startsWith('/hooks/whatsapp/')) {
    const slug = decodeURIComponent(incoming.pathname.slice('/hooks/whatsapp/'.length));
    if (!/^\d{8,15}$/.test(slug)) return json({ ok: false, message: 'Línea inválida' }, 400);
    target = `${base}/api/Agente_IA/${slug}`;
  }
  if (!base || !target) return json({ ok: false, message: 'Aviso no reconocido' }, 404);
  const headers = new Headers();
  const contentType = request.headers.get('content-type');
  if (contentType) headers.set('content-type', contentType);
  for (const name of ['authorization', 'x-webhook-secret', 'x-hub-signature-256']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const response = await fetch(`${target}${incoming.search}`, {
    method: request.method,
    headers,
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
  });
  const type = response.headers.get('content-type') || 'application/json; charset=utf-8';
  return new Response(response.body, { status: response.status, headers: { 'content-type': type } });
}

function fileKeyFromPath(pathname) {
  if (!pathname.startsWith('/files/')) return null;
  const key = decodeURIComponent(pathname.slice('/files/'.length));
  if (!key || key.includes('..') || !/^(public|private)\/[a-zA-Z0-9._/-]+$/.test(key)) return null;
  return key;
}

async function readFile(env, key) {
  if (!env.FILES) return json({ ok: false, message: 'Archivos no disponibles' }, 503);
  const object = await env.FILES.get(key);
  if (!object) return json({ ok: false, message: 'No encontrado' }, 404);
  const type = object.httpMetadata?.contentType || 'application/octet-stream';
  return new Response(object.body, {
    headers: { 'content-type': type, 'cache-control': 'private, max-age=3600' },
  });
}

async function writeFile(request, env, key) {
  if (!env.FILES) return json({ ok: false, message: 'Archivos no disponibles' }, 503);
  await env.FILES.put(key, request.body, {
    httpMetadata: { contentType: request.headers.get('content-type') || 'application/octet-stream' },
  });
  return json({ ok: true, key, url: `${new URL(request.url).origin}/files/${key}` });
}

async function removeFile(env, key) {
  if (!env.FILES) return json({ ok: false, message: 'Archivos no disponibles' }, 503);
  await env.FILES.delete(key);
  return json({ ok: true });
}

async function ensureSync(env) {
  if (!env.LIVE_SYNC) return;
  const id = env.LIVE_SYNC.idFromName('profesional');
  await env.LIVE_SYNC.get(id).fetch('https://live-sync.internal/start');
}

async function pullLiveTables(env) {
  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error('Falta la conexión a Supabase en el worker');
  for (const [table, path, primaryKey] of LIVE_PULLS) {
    const response = await fetch(`${base}/rest/v1/${path}`, {
      headers: {
        apikey: key,
        authorization: `Bearer ${key}`,
        accept: 'application/json',
      },
    });
    if (!response.ok) {
      await recordFailure(env, 'sync', table, `Supabase respondió ${response.status}`, null);
      continue;
    }
    const rows = await response.json().catch(() => null);
    if (!Array.isArray(rows) || !rows.length) continue;
    await upsertRows(env, table, rows, primaryKey);
  }
}

async function upsertRows(env, table, rows, primaryKey) {
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))]
    .filter((key) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key));
  if (!keys.length) return;
  const conflict = primaryKey.filter((key) => keys.includes(key));
  const updates = keys.filter((key) => !conflict.includes(key))
    .map((key) => `${quoteIdent(key)} = excluded.${quoteIdent(key)}`);
  const sql = conflict.length
    ? `INSERT INTO ${quoteIdent(table)} (${keys.map(quoteIdent).join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) ON CONFLICT(${conflict.map(quoteIdent).join(', ')}) DO ${updates.length ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}`
    : `INSERT INTO ${quoteIdent(table)} (${keys.map(quoteIdent).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  for (let index = 0; index < rows.length; index += 40) {
    const chunk = rows.slice(index, index + 40);
    await env.DB.batch(chunk.map((row) => env.DB.prepare(sql).bind(...keys.map((key) => {
      const value = row[key];
      if (value === undefined) return null;
      if (typeof value === 'boolean') return value ? 1 : 0;
      if (value && typeof value === 'object') return JSON.stringify(value);
      return value;
    }))));
  }
}

async function tryCronLock(env) {
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 55000).toISOString();
  const token = crypto.randomUUID();
  const { results } = await env.DB.prepare(
    `INSERT INTO worker_locks (lock_key, owner, lock_token, acquired_at, expires_at)
     VALUES ('app-crons', 'cloudflare', ?, ?, ?)
     ON CONFLICT(lock_key) DO UPDATE SET
       owner = excluded.owner,
       lock_token = excluded.lock_token,
       acquired_at = excluded.acquired_at,
       expires_at = excluded.expires_at
     WHERE worker_locks.expires_at <= excluded.acquired_at
     RETURNING lock_token`,
  ).bind(token, now, expires).all();
  return results?.[0]?.lock_token === token;
}

async function runAppCrons(env) {
  if (env.CRON_ENABLED !== '1') return;
  const locked = await tryCronLock(env);
  if (!locked) return;
  const base = String(env.APP_BASE_URL || '').replace(/\/$/, '');
  if (!base || !env.CRON_SECRET) {
    await recordFailure(env, 'cron', 'app', 'Falta la URL o el secreto del cron', null);
    return;
  }
  for (const [path, name] of APP_CRONS) {
    try {
      const response = await fetch(`${base}${path}`, {
        headers: { authorization: `Bearer ${env.CRON_SECRET}` },
      });
      await recordJob(env, name, response.ok, `HTTP ${response.status}`);
    } catch (error) {
      await recordFailure(env, 'cron', name, error.message || 'No se pudo llamar', null);
    }
  }
}

export class LiveSync {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch() {
    return new Response('ok');
  }

  async alarm() {
    // No reprogramar: la copia cada 5 segundos cargaba Supabase y D1
    // y llegaba a cortar el guardado del destino.
  }
}

async function runHeartbeat(env) {
  try {
    const trips = await env.DB.prepare('SELECT COUNT(*) AS total FROM trips').first();
    await recordJob(env, 'heartbeat', true, `D1 responde. Viajes copiados: ${Number(trips?.total || 0)}.`);
  } catch (error) {
    const message = error.message || 'El cron no pudo leer D1';
    try {
      await recordFailure(env, 'cron', 'heartbeat', message, null);
    } catch {
      // La propia tabla de fallas no está. El próximo request de salud lo va a mostrar.
    }
  }
  try {
    if (env.CRON_TARGET === 'cloudflare') {
      if (env.CRON_ENABLED === '1') {
        const locked = await tryCronLock(env);
        if (locked) {
          const cycle = await runCfOnlyDispatch(env);
          await recordJob(env, 'cf-dispatch', true, `D1 asignó ${cycle.assigned} y dejó ${cycle.noDriver} sin chofer. Sin aviso.`);
        }
      }
    } else {
      await runAppCrons(env);
    }
  } catch (error) {
    try {
      await recordFailure(env, 'cron', 'app', error.message || 'No se pudo disparar', null);
    } catch {
      // Sin tabla de fallas.
    }
  }
}

async function listFailures(env) {
  const { results } = await env.DB.prepare(
    'SELECT id, area, operation, message, detail, created_at FROM cf_failures ORDER BY id DESC LIMIT 80',
  ).all();
  return json({ ok: true, failures: results || [] });
}

async function listJobs(env) {
  const { results } = await env.DB.prepare(
    'SELECT id, job, ok, message, created_at FROM cf_job_runs ORDER BY id DESC LIMIT 20',
  ).all();
  return json({ ok: true, jobs: results || [] });
}

async function addFailure(request, env) {
  const body = await request.json().catch(() => ({}));
  await recordFailure(env, body.area, body.operation, body.message, body.detail);
  return json({ ok: true });
}

async function cloudflareOnlyJob(pathname, env) {
  if (env.CRON_TARGET !== 'cloudflare') {
    return json({
      ok: false,
      skipped: true,
      supabase: false,
      message: 'Este worker sigue con el cron de producción. No se tocó la base.',
    }, 409);
  }
  try {
    if (pathname === '/cf/queues') return json(await readCfOnlyQueues(env));
    const cycle = await runCfOnlyDispatch(env);
    try {
      await recordJob(env, 'cf-dispatch', true, `D1 asignó ${cycle.assigned} y dejó ${cycle.noDriver} sin chofer. Sin aviso.`);
    } catch {
      // La tabla de corridas puede no existir en la base local.
    }
    return json(cycle);
  } catch (error) {
    return json({
      ok: false,
      supabase: false,
      notified: false,
      message: String(error?.message || 'D1 no pudo correr el despacho').slice(0, 300),
    }, 500);
  }
}

async function relay(request, env) {
  const body = await request.json().catch(() => null);
  const query = buildRestQuery({
    method: body?.method,
    table: body?.table,
    search: body?.search || '',
    body: body?.body,
    prefer: body?.prefer || '',
    accept: body?.accept || '',
  });
  if (!query || query.unsupported) {
    return json({ ok: false, unsupported: true, message: query?.unsupported || 'consulta' });
  }
  const statement = env.DB.prepare(query.sql).bind(...(query.params || []));
  try {
    if (/^\s*select/i.test(query.sql) || /returning/i.test(query.sql)) {
      const { results } = await statement.all();
      const rows = results || [];
      let total = null;
      if (query.countSql) {
        const count = await env.DB.prepare(query.countSql).bind(...(query.params || [])).first();
        total = Number(count?.total || 0);
      }
      if (query.wantsObject && rows.length !== 1) {
        return json({
          ok: false,
          status: 406,
          code: 'PGRST116',
          message: 'Se pidió una sola fila y la consulta devolvió otra cantidad',
        }, 406);
      }
      return json({
        ok: true,
        data: query.wantsObject ? rows[0] : rows,
        total,
      });
    }
    await statement.run();
    return json({ ok: true, data: null });
  } catch (error) {
    return json({
      ok: false,
      unsupported: true,
      message: String(error?.message || 'Cloudflare no pudo ejecutar la consulta').slice(0, 300),
    });
  }
}

function quoteIdent(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

async function importRows(request, env) {
  const body = await request.json().catch(() => null);
  const table = String(body?.table || '');
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  const primaryKey = Array.isArray(body?.primaryKey) ? body.primaryKey : [];
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table) || !rows.length) {
    return json({ ok: false, message: 'Import incompleto' }, 400);
  }
  const keys = Object.keys(rows[0]).filter((key) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key));
  const conflict = primaryKey.filter((key) => keys.includes(key));
  const updates = keys.filter((key) => !conflict.includes(key)).map((key) => `${quoteIdent(key)} = excluded.${quoteIdent(key)}`);
  const sql = conflict.length
    ? `INSERT INTO ${quoteIdent(table)} (${keys.map(quoteIdent).join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) ON CONFLICT(${conflict.map(quoteIdent).join(', ')}) DO ${updates.length ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}`
    : `INSERT INTO ${quoteIdent(table)} (${keys.map(quoteIdent).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  const statements = rows.map((row) => env.DB.prepare(sql).bind(...keys.map((key) => {
    const value = row[key];
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value && typeof value === 'object') return JSON.stringify(value);
    return value;
  })));
  await env.DB.batch(statements);
  return json({ ok: true, inserted: rows.length });
}

async function mirrorTrip(request, env) {
  const body = await request.json().catch(() => null);
  const id = String(body?.id || '').trim();
  if (!id) return json({ ok: false, message: 'Falta el viaje' }, 400);
  await env.DB.prepare(
    `INSERT INTO trips (
      id, status, driver_id, passenger_name, passenger_phone, origin_address, origin_lat, origin_lng,
      destination_address, destination_lat, destination_lng, notes, dispatch_status, next_after_trip_id,
      price, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      driver_id = excluded.driver_id,
      passenger_name = excluded.passenger_name,
      passenger_phone = excluded.passenger_phone,
      origin_address = excluded.origin_address,
      origin_lat = excluded.origin_lat,
      origin_lng = excluded.origin_lng,
      destination_address = excluded.destination_address,
      destination_lat = excluded.destination_lat,
      destination_lng = excluded.destination_lng,
      notes = excluded.notes,
      dispatch_status = excluded.dispatch_status,
      next_after_trip_id = excluded.next_after_trip_id,
      price = excluded.price,
      updated_at = excluded.updated_at`,
  ).bind(
    id,
    body.status || null,
    body.driver_id || null,
    body.passenger_name || null,
    body.passenger_phone || null,
    body.origin_address || null,
    numberOrNull(body.origin_lat),
    numberOrNull(body.origin_lng),
    body.destination_address || null,
    numberOrNull(body.destination_lat),
    numberOrNull(body.destination_lng),
    body.notes || null,
    body.dispatch_status || null,
    body.next_after_trip_id || null,
    numberOrNull(body.price),
    body.created_at || nowIso(),
    nowIso(),
  ).run();
  return json({ ok: true });
}

async function mirrorDriver(request, env) {
  const body = await request.json().catch(() => null);
  const id = String(body?.id || '').trim();
  if (!id) return json({ ok: false, message: 'Falta el chofer' }, 400);
  await env.DB.prepare(
    `INSERT INTO drivers (
      id, full_name, phone, is_online, is_available, current_lat, current_lng, driver_number, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      full_name = excluded.full_name,
      phone = excluded.phone,
      is_online = excluded.is_online,
      is_available = excluded.is_available,
      current_lat = excluded.current_lat,
      current_lng = excluded.current_lng,
      driver_number = excluded.driver_number,
      updated_at = excluded.updated_at`,
  ).bind(
    id,
    body.full_name || null,
    body.phone || null,
    body.is_online ? 1 : 0,
    body.is_available ? 1 : 0,
    numberOrNull(body.current_lat),
    numberOrNull(body.current_lng),
    numberOrNull(body.driver_number),
    nowIso(),
  ).run();
  return json({ ok: true });
}

function numberOrNull(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
