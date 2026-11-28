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
  it('todo pasa primero por Cloudflare, tambien viajes y direcciones', () => {
    expect(restPlan('settings', 'GET')).toBe('cloudflare-first');
    expect(restPlan('settings', 'PATCH')).toBe('cloudflare-then-supabase');
    expect(restPlan('trips', 'GET')).toBe('cloudflare-first');
    expect(restPlan('drivers', 'HEAD')).toBe('cloudflare-first');
    expect(restPlan('trip_tracking', 'GET')).toBe('cloudflare-first');
    expect(restPlan('trips', 'PATCH')).toBe('cloudflare-then-supabase');
    expect(restPlan('google_place_details_cache', 'POST')).toBe('cloudflare-then-supabase');
    expect(restPlan('driver_locations', 'POST')).toBe('cloudflare-then-supabase');
    expect(restPlan('passenger_auth_sessions', 'GET')).toBe('supabase-first');
    expect(restPlan('passenger_otp_codes', 'POST')).toBe('supabase-then-cloudflare');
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
    expect(parseSupabaseRest('https://profesional-api.profesional-app.workers.dev/health')).toBeNull();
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
