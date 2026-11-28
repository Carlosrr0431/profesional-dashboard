import { validateCronAuth } from './cronAuth';

function workerConfig() {
  const baseUrl = String(process.env.CLOUDFLARE_PLATFORM_URL || '').replace(/\/$/, '');
  const secret = String(process.env.CLOUDFLARE_PLATFORM_SECRET || '');
  if (!baseUrl || !secret) return null;
  return { baseUrl, secret };
}

export async function callCloudflareOnly(path, request) {
  const auth = validateCronAuth({
    headers: request.headers,
    searchParams: request.nextUrl?.searchParams,
    cronSecret: process.env.CRON_SECRET || '',
  });
  if (!auth.ok) {
    return Response.json({ ok: false, message: 'No autorizado' }, { status: 401 });
  }
  const config = workerConfig();
  if (!config) {
    return Response.json({ ok: false, message: 'Cloudflare no está configurado.' }, { status: 503 });
  }
  const response = await fetch(`${config.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.secret}`,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: '{}',
    cache: 'no-store',
  });
  const payload = await response.json().catch(() => null);
  return Response.json(payload || { ok: false, message: 'Cloudflare no respondió.' }, { status: response.status });
}
