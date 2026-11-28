import { createBrowserClient } from '@supabase/ssr';
import { headerObject, parseSupabaseRest } from './cloudflareRest';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseKey) {
  throw new Error(
    'Missing Supabase env vars. Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY (or SUPABASE_URL/SUPABASE_ANON_KEY).'
  );
}

async function browserRestFetch(input, init) {
  const url = typeof input === 'string' ? input : input?.url;
  if (!parseSupabaseRest(url)) return fetch(input, init);
  const response = await fetch('/api/data/relay', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url,
      method: init?.method || 'GET',
      headers: headerObject(init?.headers),
      body: typeof init?.body === 'string' ? init.body : null,
    }),
  });
  if (response.status === 401 || response.status === 403) return fetch(input, init);
  return response;
}

export const supabase = createBrowserClient(supabaseUrl, supabaseKey, {
  realtime: {
    params: {
      // Flota grande: 10 EPS descartaba updates de GPS en el mapa.
      eventsPerSecond: 40,
    },
  },
  ...(typeof window === 'undefined' ? {} : { global: { fetch: browserRestFetch } }),
});
