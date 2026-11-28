import { reportCloudflareFailure } from './cloudflarePlatform';

function platformConfig() {
  const baseUrl = String(process.env.CLOUDFLARE_PLATFORM_URL || '').replace(/\/$/, '');
  const secret = String(process.env.CLOUDFLARE_PLATFORM_SECRET || '');
  if (!baseUrl || !secret) return null;
  return { baseUrl, secret };
}

export function safeFileKey(value) {
  const key = String(value || '').replace(/^\/+/, '');
  if (!key || key.includes('..') || !/^(public|private)\/[a-zA-Z0-9._/-]+$/.test(key)) return null;
  return key;
}

export function cloudflareFileUrl(key) {
  const config = platformConfig();
  if (!config) return null;
  return `${config.baseUrl}/files/${key}`;
}

export async function putCloudflareFile({ key, bytes, contentType }) {
  const config = platformConfig();
  const safeKey = safeFileKey(key);
  if (!config || !safeKey) {
    const error = new Error('Cloudflare todavía no está configurado.');
    error.code = 'not_configured';
    throw error;
  }
  const response = await fetch(`${config.baseUrl}/files/${safeKey}`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${config.secret}`,
      'content-type': contentType || 'application/octet-stream',
    },
    body: bytes,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok === false) {
    const error = new Error(payload?.message || 'Cloudflare no guardó el archivo.');
    error.status = response.status || 502;
    throw error;
  }
  return { key: safeKey, url: payload.url || cloudflareFileUrl(safeKey) };
}

export async function deleteCloudflareFile(key) {
  const config = platformConfig();
  const safeKey = safeFileKey(key);
  if (!config || !safeKey) return false;
  const response = await fetch(`${config.baseUrl}/files/${safeKey}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${config.secret}` },
  });
  return response.ok;
}

export async function readCloudflareFile(key) {
  const config = platformConfig();
  const safeKey = safeFileKey(key);
  if (!config || !safeKey) return null;
  const response = await fetch(`${config.baseUrl}/files/${safeKey}`, {
    headers: { authorization: `Bearer ${config.secret}` },
  });
  if (!response.ok) return null;
  return response;
}

export async function storeFileWithFallback({
  key,
  bytes,
  contentType,
  supabase,
  bucket,
  path,
  upsert = false,
  area = 'archivos',
}) {
  try {
    const stored = await putCloudflareFile({ key, bytes, contentType });
    return { url: stored.url, storagePath: `cf:${stored.key}`, backend: 'cloudflare' };
  } catch (error) {
    if (error?.code !== 'not_configured') {
      await reportCloudflareFailure({
        area,
        operation: 'archivo',
        message: error?.message || 'Cloudflare no guardó el archivo',
      });
    }
    const { error: uploadError } = await supabase.storage
      .from(bucket)
      .upload(path, bytes, { contentType, upsert });
    if (uploadError) throw uploadError;
    const { data } = supabase.storage.from(bucket).getPublicUrl(path);
    return { url: data.publicUrl, storagePath: path, backend: 'supabase' };
  }
}
