import { resolveTripPickupCoords } from '../../shared/trip-contract.js';

/** Punto amarillo del mapa mientras el viaje sigue en cola o en oferta, antes de que lo acepten. */
export function queuedMapPoint(trip) {
  if (!trip?.id) return null;
  const notes = String(trip.notes || '');
  if (notes.includes('[NOTE_ONLY]')) return null;
  const status = String(trip.status || '').toLowerCase();
  if (status !== 'queued' && status !== 'pending') return null;
  if (trip.accepted_at) return null;
  const pickup = resolveTripPickupCoords(trip);
  const lat = Number(pickup?.lat);
  const lng = Number(pickup?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    id: trip.id,
    lat,
    lng,
    status,
    createdAt: trip.created_at || trip.createdAt || null,
    passengerName: trip.passenger_name || trip.passengerName || 'Pasajero',
    address: pickup.address || trip.origin_address || trip.destination_address || '',
  };
}
