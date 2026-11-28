import { NextResponse } from 'next/server';
import { requireAdminUser } from '../../../../src/lib/adminAuthServer';
import { readCloudflareFile, safeFileKey } from '../../../../src/lib/cloudflareFiles';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request) {
  const auth = await requireAdminUser(request);
  if (!auth.user) {
    return NextResponse.json({ ok: false, message: auth.error || 'No autorizado' }, { status: auth.status || 401 });
  }
  const key = safeFileKey(new URL(request.url).searchParams.get('key'));
  if (!key || !key.startsWith('private/')) {
    return NextResponse.json({ ok: false, message: 'Archivo inválido.' }, { status: 400 });
  }
  const file = await readCloudflareFile(key);
  if (!file) {
    return NextResponse.json({ ok: false, message: 'No encontramos el archivo.' }, { status: 404 });
  }
  const type = file.headers.get('content-type') || 'application/octet-stream';
  return new NextResponse(file.body, {
    headers: { 'content-type': type, 'cache-control': 'private, max-age=300' },
  });
}
