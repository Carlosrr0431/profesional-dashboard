import { NextResponse } from 'next/server';
import { requireAdminUser } from '../../../src/lib/adminAuthServer';
import { getSupabaseAdmin } from '../../../src/lib/supabaseAdmin';
import { safeFileKey, storeFileWithFallback } from '../../../src/lib/cloudflareFiles';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request) {
  const auth = await requireAdminUser(request);
  if (!auth.user) {
    return NextResponse.json({ ok: false, message: auth.error || 'No autorizado' }, { status: auth.status || 401 });
  }

  const form = await request.formData().catch(() => null);
  const file = form?.get('file');
  const relative = String(form?.get('path') || '').replace(/^\/+/, '');
  const key = safeFileKey(`public/voice/${relative}`);
  if (!file || typeof file.arrayBuffer !== 'function' || !key) {
    return NextResponse.json({ ok: false, message: 'Audio inválido.' }, { status: 400 });
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) {
    return NextResponse.json({ ok: false, message: 'El audio no es válido.' }, { status: 400 });
  }

  const stored = await storeFileWithFallback({
    key,
    bytes,
    contentType: 'audio/wav',
    supabase: getSupabaseAdmin(),
    bucket: 'voice-messages',
    path: relative,
    upsert: true,
    area: 'audios',
  });
  return NextResponse.json({ ok: true, url: stored.url, backend: stored.backend });
}
