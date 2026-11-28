const { isPointLookup, parseSupabaseRest, restPlan, reviveRestData } = require('../../src/lib/cloudflareRest');
const { safeFileKey } = require('../../src/lib/cloudflareFiles');

describe('archivos en Cloudflare', () => {
  it('acepta una ruta pública y rechaza una que sale de la carpeta', () => {
    expect(safeFileKey('public/voice/chofer/nota.wav')).toBe('public/voice/chofer/nota.wav');
    expect(safeFileKey('private/applicants/a/dni/foto.jpg')).toBe('private/applicants/a/dni/foto.jpg');
    expect(safeFileKey('../secret')).toBeNull();
    expect(safeFileKey('voice/nota.wav')).toBeNull();
  });
});


describe('plan de lectura y escritura', () => {
  it('una tabla histórica se lee primero en Cloudflare', () => {
    expect(restPlan('settings', 'GET')).toBe('cloudflare-first');
    expect(restPlan('settings', 'PATCH')).toBe('cloudflare-then-supabase');
  });

  it('viajes, choferes y direcciones no pasan por Cloudflare', () => {
    expect(restPlan('trips', 'GET')).toBe('supabase-only');
    expect(restPlan('drivers', 'HEAD')).toBe('supabase-only');
    expect(restPlan('trip_tracking', 'GET')).toBe('supabase-only');
    expect(restPlan('trips', 'PATCH')).toBe('supabase-only');
    expect(restPlan('google_place_details_cache', 'POST')).toBe('supabase-only');
    expect(restPlan('driver_locations', 'POST')).toBe('supabase-only');
  });

  it('una búsqueda por id vacío puede completarse desde Supabase', () => {
    expect(isPointLookup('?id=eq.abc&select=*')).toBe(true);
    expect(isPointLookup('?place_id=eq.google:abc')).toBe(true);
    expect(isPointLookup('?status=eq.queued')).toBe(false);
  });

  it('reconoce solo REST del proyecto y deja afuera auth y funciones', () => {
    expect(parseSupabaseRest('https://xzabzbrolmkezljsyycr.supabase.co/rest/v1/settings?select=*').table).toBe('settings');
    expect(parseSupabaseRest('https://xzabzbrolmkezljsyycr.supabase.co/auth/v1/user')).toBeNull();
    expect(parseSupabaseRest('https://xzabzbrolmkezljsyycr.supabase.co/rest/v1/rpc/dispatch').rpc).toBe('dispatch');
    expect(parseSupabaseRest('https://profesional-api.carlos-facundo-rr5569.workers.dev/health')).toBeNull();
  });

  it('vuelve a convertir booleanos y JSON que D1 guarda como texto', () => {
    const row = reviveRestData('trips', {
      wait_fee_settled: 1,
      wa_context: '{"origen":"panel"}',
    });
    const driver = reviveRestData('drivers', { is_available: 0 });
    expect(row.wait_fee_settled).toBe(true);
    expect(row.wa_context).toEqual({ origen: 'panel' });
    expect(driver.is_available).toBe(false);
  });
});
