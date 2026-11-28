const { parseSupabaseRest, restPlan, reviveRestData } = require('../../src/lib/cloudflareRest');

describe('plan de lectura y escritura', () => {
  it('una tabla histórica se lee primero en Cloudflare', () => {
    expect(restPlan('settings', 'GET')).toBe('cloudflare-first');
    expect(restPlan('google_places_search_cache', 'PATCH')).toBe('cloudflare-then-supabase');
  });

  it('viajes y choferes se leen de Supabase mientras el celular escribe ahí', () => {
    expect(restPlan('trips', 'GET')).toBe('supabase-first');
    expect(restPlan('drivers', 'HEAD')).toBe('supabase-first');
    expect(restPlan('trip_tracking', 'GET')).toBe('supabase-first');
    expect(restPlan('trips', 'PATCH')).toBe('supabase-then-cloudflare');
    expect(restPlan('driver_locations', 'POST')).toBe('supabase-then-cloudflare');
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
