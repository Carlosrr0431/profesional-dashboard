import { reportCloudflareFailure } from './cloudflarePlatform';
import { D1_PRIMARY_KEYS } from './d1ColumnTypes';
import {
  headerObject,
  objectRequiredResponse,
  isPointLookup,
  parseSupabaseRest,
  postgrestResponse,
  restPlan,
  reviveRestData,
} from './cloudflareRest';

let directFetch = (...args) => globalThis.fetch(...args);
const seenAt = new Map();

function platformConfig() {
  const baseUrl = String(process.env.CLOUDFLARE_PLATFORM_URL || '').replace(/\/$/, '');
  const secret = String(process.env.CLOUDFLARE_PLATFORM_SECRET || '');
  if (!baseUrl || !secret) return null;
  return { baseUrl, secret };
}

function isProjectRest(url) {
  const parsed = parseSupabaseRest(url);
  if (!parsed) return null;
  const allowed = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
  if (!allowed) return parsed;
  try {
    if (new URL(url).host !== new URL(allowed).host) return null;
  } catch {
    return null;
  }
  return parsed;
}

function logOnce(key, area, operation, message) {
  const now = Date.now();
  const previous = seenAt.get(key) || 0;
  if (now - previous < 10 * 60 * 1000) return;
  seenAt.set(key, now);
  reportCloudflareFailure({
    area,
    operation,
    message: String(message || 'Error').slice(0, 300),
  }).catch(() => {});
}

function requestOptions(input, init) {
  if (init) return init;
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return {
      method: input.method,
      headers: input.headers,
      body: input.method === 'GET' || input.method === 'HEAD' ? undefined : input.clone().body,
    };
  }
  return {};
}

async function jsonBody(options) {
  const body = options?.body;
  if (body == null || body === '') return null;
  if (typeof body !== 'string') return null;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

async function callWorker(path, body) {
  const config = platformConfig();
  if (!config) {
    const error = new Error('Cloudflare todavía no está configurado.');
    error.code = 'not_configured';
    throw error;
  }
  const response = await directFetch(`${config.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.secret}`,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  const payload = await response.json().catch(() => null);
  return { response, payload };
}

function cloudflareResult(table, method, payload) {
  if (payload?.status === 406 || payload?.code === 'PGRST116') {
    return objectRequiredResponse(payload.message);
  }
  return postgrestResponse({
    data: reviveRestData(table, payload?.data),
    total: payload?.total,
    method,
  });
}

async function readCloudflare(url, options, parsed) {
  const headers = headerObject(options.headers);
  const { response, payload } = await callWorker('/relay', {
    method: options.method || 'GET',
    table: parsed.table,
    search: parsed.search,
    prefer: headers.prefer || '',
    accept: headers.accept || '',
  });
  if (payload?.status === 406 || payload?.code === 'PGRST116') return cloudflareResult(parsed.table, options.method, payload);
  if (!response.ok || payload?.unsupported || payload?.ok === false) {
    const error = new Error(payload?.message || 'Cloudflare no pudo leer la tabla');
    error.unsupported = Boolean(payload?.unsupported);
    throw error;
  }
  return cloudflareResult(parsed.table, options.method, payload);
}

async function copyRows(table, response) {
  const type = response.headers.get('content-type') || '';
  if (!response.ok || !type.includes('json')) return;
  const data = await response.json().catch(() => null);
  const rows = Array.isArray(data) ? data : (data && typeof data === 'object' ? [data] : []);
  if (!rows.length) return;
  const { response: saved, payload } = await callWorker('/import', {
    table,
    rows,
    primaryKey: D1_PRIMARY_KEYS[table] || [],
  });
  if (!saved.ok || payload?.ok === false) {
    throw new Error(payload?.message || 'No se pudo copiar la fila a Cloudflare');
  }
}

async function readSupabaseFirst(url, options, parsed) {
  try {
    const response = await directFetch(url, options);
    if (response.status < 500) return response;
    throw new Error(`Supabase respondió ${response.status}`);
  } catch (error) {
    logOnce(`live-read:${parsed.table}`, 'lectura', parsed.table, error.message || 'Supabase no respondió');
    try {
      return await readCloudflare(url, options, parsed);
    } catch (cloudflareError) {
      logOnce(`live-read-cf:${parsed.table}`, 'lectura', parsed.table, cloudflareError.message || 'Cloudflare no pudo leer');
      return new Response(JSON.stringify({ message: 'No se pudo leer' }), {
        status: 503,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
  }
}

async function emptyPointLookup(response, parsed, options) {
  const method = String(options.method || 'GET').toUpperCase();
  if (method !== 'GET' || !isPointLookup(parsed.search)) return false;
  const body = await response.clone().text();
  return body === '[]' || body === 'null';
}

async function readCloudflareFirst(url, options, parsed) {
  try {
    const response = await readCloudflare(url, options, parsed);
    if (await emptyPointLookup(response, parsed, options)) {
      const fresh = await directFetch(url, options);
      if (fresh.ok) {
        await copyRows(parsed.table, fresh.clone()).catch((error) => {
          logOnce(`backfill:${parsed.table}`, 'lectura', parsed.table, error.message || 'No se pudo copiar la fila');
        });
      }
      return fresh;
    }
    return response;
  } catch (error) {
    if (error?.code !== 'not_configured') {
      logOnce(`read:${parsed.table}`, 'lectura', parsed.table, error.message || 'Cloudflare no pudo leer');
    }
    return directFetch(url, options);
  }
}

async function writeCloudflareThenSupabase(url, options, parsed) {
  const headers = headerObject(options.headers);
  try {
    const { response, payload } = await callWorker('/relay', {
      method: options.method || 'POST',
      table: parsed.table,
      search: parsed.search,
      body: await jsonBody(options),
      prefer: headers.prefer || '',
      accept: headers.accept || '',
    });
    const cloudflareFailed = !response.ok || !payload?.ok || payload.unsupported || payload.status === 406;
    if (cloudflareFailed) {
      logOnce(
        `write:${parsed.table}`,
        'escritura',
        parsed.table,
        payload?.message || 'Cloudflare no pudo escribir',
      );
    }
  } catch (error) {
    if (error?.code !== 'not_configured') {
      logOnce(`write:${parsed.table}`, 'escritura', parsed.table, error.message || 'Cloudflare no pudo escribir');
    }
  }

  const mirrored = await directFetch(url, options);
  if (mirrored.ok) {
    await copyRows(parsed.table, mirrored.clone()).catch((error) => {
      logOnce(`copy:${parsed.table}`, 'escritura', parsed.table, error.message || 'No se pudo copiar a Cloudflare');
    });
  }
  return mirrored;
}

async function writeSupabaseThenCloudflare(url, options, parsed) {
  let response;
  try {
    response = await directFetch(url, options);
  } catch (error) {
    logOnce(`live-write:${parsed.table}`, 'escritura', parsed.table, error.message || 'Supabase no respondió');
    try {
      return await writeOnly(options, parsed);
    } catch (cloudflareError) {
      logOnce(`live-write-cf:${parsed.table}`, 'escritura', parsed.table, cloudflareError.message || 'Cloudflare no pudo escribir');
      return new Response(JSON.stringify({ message: 'No se pudo guardar' }), {
        status: 503,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
  }
  if (response.status >= 500) {
    logOnce(`live-write:${parsed.table}`, 'escritura', parsed.table, `Supabase respondió ${response.status}`);
    try {
      return await writeOnly(options, parsed);
    } catch (error) {
      logOnce(`live-write-cf:${parsed.table}`, 'escritura', parsed.table, error.message || 'Cloudflare no pudo escribir');
      return response;
    }
  }
  if (response.ok) {
    await copyRows(parsed.table, response.clone()).catch((error) => {
      logOnce(`copy:${parsed.table}`, 'escritura', parsed.table, error.message || 'No se pudo copiar a Cloudflare');
    });
  }
  return response;
}

async function writeOnly(options, parsed) {
  const headers = headerObject(options.headers);
  const { response, payload } = await callWorker('/relay', {
    method: options.method || 'POST',
    table: parsed.table,
    search: parsed.search,
    body: await jsonBody(options),
    prefer: headers.prefer || '',
    accept: headers.accept || '',
  });
  if (!response.ok || payload?.unsupported || payload?.ok === false) {
    throw new Error(payload?.message || 'Cloudflare no pudo escribir');
  }
  return cloudflareResult(parsed.table, options.method, payload);
}

async function readBodyText(options) {
  const body = options?.body;
  if (body == null || body === '') return '';
  if (typeof body === 'string') return body;
  try {
    return await new Response(body).text();
  } catch {
    return '';
  }
}

async function rpcViaCloudflare(name, raw) {
  const config = platformConfig();
  if (!config) return null;
  let args = {};
  if (raw) {
    try { args = JSON.parse(raw); } catch { args = {}; }
  }
  const response = await directFetch(`${config.baseUrl}/rpc`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.secret}`,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ rpc: name, args }),
    cache: 'no-store',
  });
  if (response.headers.get('x-rpc-executed') === '1') return response;
  throw new Error('Cloudflare no pudo ejecutar la función');
}

export async function proxySupabaseRest(input, init) {
  const url = typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input || '');
  const options = requestOptions(input, init);
  const parsed = isProjectRest(url);
  if (!parsed || !platformConfig()) return directFetch(input, init || options);
  if (parsed.rpc) {
    const raw = await readBodyText(options);
    try {
      const executed = await rpcViaCloudflare(parsed.rpc, raw);
      if (executed) return executed;
    } catch (error) {
      logOnce(`rpc:${parsed.rpc}`, 'lectura', parsed.rpc, error.message || 'Cloudflare no pudo ejecutar la función');
    }
    return directFetch(url, { ...options, body: raw || undefined });
  }
  const plan = restPlan(parsed.table, options.method || 'GET');
  if (plan === 'supabase-only') return directFetch(url, options);
  if (plan === 'supabase-first') return readSupabaseFirst(url, options, parsed);
  if (plan === 'supabase-then-cloudflare') return writeSupabaseThenCloudflare(url, options, parsed);
  if (plan === 'cloudflare-first') return readCloudflareFirst(url, options, parsed);
  return writeCloudflareThenSupabase(url, options, parsed);
}

export function installCloudflareRestProxy() {
  if (globalThis.__profesionalCloudflareRest) return;
  if (!platformConfig()) return;
  globalThis.__profesionalCloudflareRest = true;
  directFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (input, init) => {
    const url = typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input || '');
    if (!isProjectRest(url)) return directFetch(input, init);
    return proxySupabaseRest(input, init);
  };
}
