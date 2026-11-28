const EARTH_KM = 6371;

export function haversineKm(lat1, lng1, lat2, lng2) {
  const aLat = Number(lat1);
  const aLng = Number(lng1);
  const bLat = Number(lat2);
  const bLng = Number(lng2);
  if (![aLat, aLng, bLat, bLng].every(Number.isFinite)) return null;
  const dLat = (bLat - aLat) * Math.PI / 180;
  const dLng = (bLng - aLng) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(aLat * Math.PI / 180) * Math.cos(bLat * Math.PI / 180)
    * Math.sin(dLng / 2) ** 2;
  return EARTH_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Elige el chofer libre más cercano dentro de los radios, de menor a mayor.
 * No avisa por push ni WhatsApp: eso duplicaría la oferta del cron de producción.
 */
export function pickNearestDriver(drivers, originLat, originLng, radiiKm = [1, 2]) {
  const ranked = [];
  for (const driver of drivers || []) {
    if (!driver || driver.busy) continue;
    const km = haversineKm(originLat, originLng, driver.lat, driver.lng);
    if (km == null) continue;
    ranked.push({ id: driver.id, km });
  }
  ranked.sort((a, b) => a.km - b.km);
  const nearest = ranked[0] || null;
  for (const radius of radiiKm) {
    const match = ranked.find((driver) => driver.km <= radius);
    if (match) return { driverId: match.id, distanceKm: match.km, radiusKm: radius, nearestKm: nearest.km };
  }
  return { driverId: null, distanceKm: null, radiusKm: radiiKm[radiiKm.length - 1] || null, nearestKm: nearest?.km ?? null };
}
