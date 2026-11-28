import {
  headerObject,
  parseSupabaseRest,
  postgrestResponse,
  reviveRestData,
} from './cloudflareRest';

let directFetch = (...args) => globalThis.fetch(...args);

export function cloudflareOnlyEnabled(env = process.env) {
  if (env.CLOUDFLARE_ONLY === '0') return false;
  if (env.CLOUDFLARE_ONLY === '1') return true;
  return env.VERCEL_GIT_COMMIT_REF === 'cloudflare-migracion';
}

function platformConfig() {
  const baseUrl = String(process.env.CLOUDFLARE_PLATFORM_URL || '').replace(/\/$/, '');
  const secret = String(process.env.CLOUDFLARE_PLATFORM_SECRET || '');
  if (!baseUrl || !secret) return null;
  return { baseUrl, secret };
}

function supabaseUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (!url.hostname.endsWith('.supabase.co')) return null;
    return url;
  } catch {
    return null;
  }
}

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

async function relay(parsed, options) {
  const config = platformConfig();
  if (!config) {
    return jsonResponse({ message: 'Cloudflare no está configurado en este servidor.' }, 503);
  }
  const headers = headerObject(options.headers);
  let body = null;
  if (typeof options.body === 'string' && options.body) {
    try {
      body = JSON.parse(options.body);
    } catch {
      body = null;
    }
  }
  const response = await directFetch(`${config.baseUrl}/relay`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.secret}`,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      method: options.method || 'GET',
      table: parsed.table,
      search: parsed.search,
      body,
      prefer: headers.prefer || '',
      accept: headers.accept || '',
    }),
    cache: 'no-store',
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok) {
    return jsonResponse({ message: payload?.message || 'Cloudflare no pudo completar la operación.' }, response.ok ? 409 : response.status);
  }
  return postgrestResponse({
    data: reviveRestData(parsed.table, payload.data),
    total: payload.total,
    method: options.method,
  });
}

export function installCloudflareOnlyProxy() {
  if (globalThis.__profesionalCloudflareOnly) return;
  if (!cloudflareOnlyEnabled()) return;
  globalThis.__profesionalCloudflareOnly = true;
  directFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (input, init) => {
    const url = typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input || '');
    const target = supabaseUrl(url);
    if (!target) return directFetch(input, init);
    const options = init || {
      method: input instanceof Request ? input.method : 'GET',
      headers: input instanceof Request ? input.headers : undefined,
    };
    if (target.pathname.includes('/rest/v1/rpc/')) {
      return Promise.resolve(jsonResponse({
        message: 'Esa función queda afuera de la prueba sin Supabase.',
        code: 'cloudflare_only',
      }, 501));
    }
    const parsed = parseSupabaseRest(url);
    if (parsed?.table) return relay(parsed, options);
    return Promise.resolve(jsonResponse({
      message: 'Esta prueba no usa Supabase.',
      code: 'cloudflare_only',
    }, 501));
  };
}
