const { queuedMapPoint } = require('../../src/lib/queuedMapPoint');

describe('punto amarillo de la cola', () => {
  const queued = {
    id: 'viaje-1',
    status: 'queued',
    passenger_name: 'Pasajero',
    origin_address: 'Calle Jose Manuel Baca 538, Salta',
    origin_lat: -24.7989,
    origin_lng: -65.4471,
    notes: '[APPROACH_ONLY]\n[DASHBOARD]\n[PICKUP_JSON:{"address":"Calle Jose Manuel Baca 538, Salta","lat":-24.7989,"lng":-65.4471}]',
    created_at: '2026-11-29T20:00:00.000Z',
  };

  it('marca el retiro mientras el viaje está en cola', () => {
    const point = queuedMapPoint(queued);
    expect(point.lat).toBeCloseTo(-24.7989, 4);
    expect(point.lng).toBeCloseTo(-65.4471, 4);
    expect(point.status).toBe('queued');
  });

  it('sigue marcado si está ofrecido y nadie lo aceptó', () => {
    const point = queuedMapPoint({ ...queued, status: 'pending', driver_id: 'chofer-1' });
    expect(point.status).toBe('pending');
  });

  it('desaparece cuando alguien lo acepta', () => {
    expect(queuedMapPoint({ ...queued, status: 'accepted', accepted_at: '2026-11-29T20:05:00.000Z' })).toBeNull();
  });

  it('una nota sin dirección no pone un punto falso', () => {
    expect(queuedMapPoint({
      ...queued,
      notes: '[NOTE_ONLY]',
      origin_lat: -24.78,
      origin_lng: -65.41,
    })).toBeNull();
  });
});
