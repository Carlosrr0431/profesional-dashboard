import { NextResponse } from 'next/server';
import { requireAdminUser } from '../../../../src/lib/adminAuthServer';
import { parseSupabaseRest } from '../../../../src/lib/cloudflareRest';
import { proxySupabaseRest } from '../../../../src/lib/cloudflareRestProxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request) {
  const auth = await requireAdminUser(request);
  if (!auth.user) {
    return NextResponse.json(
      { message: auth.error || 'No autorizado' },
      { status: auth.status || 401 },
    );
  }

  const payload = await request.json().catch(() => null);
  const parsed = parseSupabaseRest(payload?.url);
  const allowed = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
  let sameProject = Boolean(parsed);
  if (sameProject && allowed) {
    try {
      sameProject = new URL(payload.url).host === new URL(allowed).host;
    } catch {
      sameProject = false;
    }
  }
  if (!sameProject) {
    return NextResponse.json({ message: 'Destino inválido' }, { status: 400 });
  }

  return proxySupabaseRest(payload.url, {
    method: payload.method || 'GET',
    headers: payload.headers || {},
    body: typeof payload.body === 'string' ? payload.body : undefined,
  });
}
