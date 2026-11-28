const { haversineKm, pickNearestDriver } = require('../../src/lib/cfOnlyDispatch');

describe('despacho solo en Cloudflare', () => {
  it('elige al chofer libre dentro del primer radio y no al ocupado más cerca', () => {
    const choice = pickNearestDriver([
      { id: 'cerca-ocupado', lat: -24.79, lng: -65.41, busy: true },
      { id: 'libre', lat: -24.786, lng: -65.413, busy: false },
    ], -24.785, -65.412, [1, 2]);
    expect(choice.driverId).toBe('libre');
    expect(choice.radiusKm).toBe(1);
    expect(haversineKm(-24.785, -65.412, -24.80, -65.42)).toBeGreaterThan(0);
  });

  it('no asigna si el más cercano está fuera de los radios', () => {
    const choice = pickNearestDriver([
      { id: 'lejos', lat: -24.90, lng: -65.50, busy: false },
    ], -24.78, -65.41, [1, 2]);
    expect(choice.driverId).toBeNull();
    expect(choice.nearestKm).toBeGreaterThan(2);
  });
});
