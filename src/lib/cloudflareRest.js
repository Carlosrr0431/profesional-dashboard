import { D1_COLUMN_TYPES } from './d1ColumnTypes';

const FORWARD_HEADERS = ['apikey', 'authorization', 'accept', 'prefer', 'content-type', 'range'];

export function parseSupabaseRest(value) {
  let url;
  try {
    url = new URL(String(value || ''));
  } catch {
    return null;
  }
  if (!url.hostname.endsWith('.supabase.co')) return null;
  const marker = '/rest/v1/';
  const index = url.pathname.indexOf(marker);
  if (index === -1) return null;
  const rest = decodeURIComponent(url.pathname.slice(index + marker.length));
  if (!rest) return null;
  if (rest === 'rpc' || rest.startsWith('rpc/')) {
    return { rpc: rest.split('/')[1] || 'rpc', table: null, search: url.search };
  }
  const table = rest.split('/')[0];
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) return null;
  return { rpc: null, table, search: url.search };
}

const DIRECT_TABLES = new Set([
  'trips',
  'drivers',
  'driver_locations',
  'dispatch_queue',
  'trip_dispatch_queue',
  'trip_dispatch_offers',
  'trip_tracking',
  'google_place_details_cache',
  'google_places_search_cache',
  'google_places_poi_cache',
  'google_places_usage',
  'whatsapp_messages',
  'whatsapp_conversations',
  'whatsapp_outbound_queue',
  'sms_outbound_queue',
]);

export function restPlan(table, method) {
  if (DIRECT_TABLES.has(table)) return 'supabase-only';
  const verb = String(method || 'GET').toUpperCase();
  return verb === 'GET' || verb === 'HEAD' ? 'cloudflare-first' : 'cloudflare-then-supabase';
}

export function isPointLookup(search) {
  return /(?:^|[?&])(id|trip_id|driver_id|place_id|query_key)=eq\.[^&]+/.test(String(search || ''));
}

export function headerObject(headers) {
  const source = headers instanceof Headers ? Object.fromEntries(headers.entries()) : (headers || {});
  const out = {};
  for (const key of FORWARD_HEADERS) {
    const value = source[key] || source[key.toLowerCase()];
    if (value) out[key] = value;
  }
  return out;
}

function reviveRow(table, row) {
  const spec = D1_COLUMN_TYPES[table];
  if (!spec || !row || typeof row !== 'object') return row;
  const next = { ...row };
  for (const key of spec.booleans || []) {
    if (next[key] === 1 || next[key] === '1' || next[key] === 'true' || next[key] === 't') next[key] = true;
    else if (next[key] === 0 || next[key] === '0' || next[key] === 'false' || next[key] === 'f') next[key] = false;
  }
  for (const key of spec.json || []) {
    if (typeof next[key] !== 'string') continue;
    try {
      next[key] = JSON.parse(next[key]);
    } catch {
      // El texto no era JSON. Se deja como vino.
    }
  }
  return next;
}

export function reviveRestData(table, data) {
  if (Array.isArray(data)) return data.map((row) => reviveRow(table, row));
  if (data && typeof data === 'object') return reviveRow(table, data);
  return data;
}

export function postgrestResponse({ data, total, method }) {
  const verb = String(method || 'GET').toUpperCase();
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  if (total != null) {
    const length = Array.isArray(data) ? data.length : (data ? 1 : 0);
    headers['content-range'] = length ? `0-${length - 1}/${total}` : `*/${total}`;
  }
  if (verb === 'HEAD') return new Response(null, { status: 200, headers });
  if (data == null && verb !== 'GET') return new Response(null, { status: 204, headers });
  return new Response(JSON.stringify(data ?? []), { status: 200, headers });
}

export function objectRequiredResponse(message) {
  return new Response(JSON.stringify({
    code: 'PGRST116',
    message: message || 'Se pidió una sola fila y la consulta devolvió otra cantidad',
    details: null,
    hint: null,
  }), {
    status: 406,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
