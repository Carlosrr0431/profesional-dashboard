const SIM_DRIVER = 'sim-chofer-charly';
const SIM_TRIP = 'sim-viaje-mapa';
const ORIGIN = { lat: -24.7858, lng: -65.4119, address: 'Juan Gálvez, Salta', placeId: 'google:sim-juan-galvez' };
const DEST = { lat: -24.7894, lng: -65.4102, address: 'Alvarado 500, Salta', placeId: 'google:sim-alvarado-500' };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function nowIso() {
  return new Date().toISOString();
}

function refused() {
  return json({
    ok: false,
    skipped: true,
    supabase: false,
    message: 'La simulación de Cloudflare está apagada. No se tocó la base.',
  }, 409);
}

async function tableExists(env, name) {
  const row = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).bind(name).first();
  return Boolean(row);
}

async function ensureColumn(env, table, column, type) {
  if (!(await tableExists(env, table))) return;
  const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
  if ((results || []).some((row) => row.name === column)) return;
  await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
}

export async function ensureLiveTables(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS drivers (
      id TEXT PRIMARY KEY, full_name TEXT, is_available INTEGER,
      current_lat REAL, current_lng REAL, updated_at TEXT
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS driver_locations (
      driver_id TEXT PRIMARY KEY, lat REAL, lng REAL, heading REAL, speed_kmh REAL,
      is_online INTEGER, source TEXT, recorded_at TEXT, updated_at TEXT, created_at TEXT
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS trips (
      id TEXT PRIMARY KEY, driver_id TEXT, passenger_name TEXT,
      origin_address TEXT, origin_lat REAL, origin_lng REAL,
      destination_address TEXT, destination_lat REAL, destination_lng REAL,
      status TEXT, dispatch_status TEXT, price REAL, distance_km REAL, duration_minutes INTEGER,
      commission_amount REAL, assigned_at TEXT, accepted_at TEXT, driver_arrived_at TEXT,
      started_at TEXT, pickup_at TEXT, completed_at TEXT, status_updated_at TEXT, created_at TEXT
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS dispatch_queue (
      trip_id TEXT PRIMARY KEY, queue_status TEXT, priority INTEGER, enqueued_at TEXT,
      next_attempt_at TEXT, attempts_count INTEGER, max_attempts INTEGER,
      lock_token TEXT, lock_owner TEXT, lock_acquired_at TEXT, lock_expires_at TEXT,
      last_error_code TEXT, created_at TEXT, updated_at TEXT
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS google_place_details_cache (
      id TEXT PRIMARY KEY, place_id TEXT UNIQUE, formatted_address TEXT, title TEXT, subtitle TEXT,
      lat REAL, lng REAL, types TEXT, search_text TEXT, last_seen_at TEXT, created_at TEXT, updated_at TEXT
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS google_places_search_cache (
      query_key TEXT PRIMARY KEY, suggestions TEXT, created_at TEXT, updated_at TEXT
    )`),
  ]);
  const adds = [
    ['trips', 'passenger_name', 'TEXT'],
    ['trips', 'dispatch_status', 'TEXT'],
    ['trips', 'assigned_at', 'TEXT'],
    ['trips', 'accepted_at', 'TEXT'],
    ['trips', 'driver_arrived_at', 'TEXT'],
    ['trips', 'started_at', 'TEXT'],
    ['trips', 'pickup_at', 'TEXT'],
    ['trips', 'completed_at', 'TEXT'],
    ['trips', 'price', 'REAL'],
    ['trips', 'distance_km', 'REAL'],
    ['trips', 'duration_minutes', 'INTEGER'],
    ['trips', 'commission_amount', 'REAL'],
    ['trips', 'status_updated_at', 'TEXT'],
    ['trips', 'created_at', 'TEXT'],
    ['trips', 'origin_address', 'TEXT'],
    ['trips', 'destination_address', 'TEXT'],
    ['trips', 'origin_lat', 'REAL'],
    ['trips', 'origin_lng', 'REAL'],
    ['trips', 'destination_lat', 'REAL'],
    ['trips', 'destination_lng', 'REAL'],
    ['drivers', 'full_name', 'TEXT'],
    ['drivers', 'is_available', 'INTEGER'],
    ['drivers', 'current_lat', 'REAL'],
    ['drivers', 'current_lng', 'REAL'],
    ['drivers', 'updated_at', 'TEXT'],
    ['driver_locations', 'is_online', 'INTEGER'],
    ['driver_locations', 'heading', 'REAL'],
    ['driver_locations', 'speed_kmh', 'REAL'],
    ['driver_locations', 'source', 'TEXT'],
    ['driver_locations', 'recorded_at', 'TEXT'],
    ['driver_locations', 'created_at', 'TEXT'],
    ['driver_locations', 'updated_at', 'TEXT'],
    ['dispatch_queue', 'queue_status', 'TEXT'],
    ['dispatch_queue', 'max_attempts', 'INTEGER'],
    ['dispatch_queue', 'lock_expires_at', 'TEXT'],
    ['dispatch_queue', 'priority', 'INTEGER'],
    ['dispatch_queue', 'enqueued_at', 'TEXT'],
    ['dispatch_queue', 'attempts_count', 'INTEGER'],
    ['dispatch_queue', 'next_attempt_at', 'TEXT'],
    ['dispatch_queue', 'lock_token', 'TEXT'],
    ['dispatch_queue', 'lock_owner', 'TEXT'],
    ['dispatch_queue', 'created_at', 'TEXT'],
    ['dispatch_queue', 'updated_at', 'TEXT'],
  ];
  for (const [table, column, type] of adds) {
    await ensureColumn(env, table, column, type);
  }
}

function haversineKm(aLat, aLng, bLat, bLng) {
  const toRad = (value) => (value * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function savePlace(env, place) {
  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO google_place_details_cache (
      id, place_id, formatted_address, title, subtitle, lat, lng, types, search_text, last_seen_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(place_id) DO UPDATE SET
      formatted_address = excluded.formatted_address,
      title = excluded.title,
      subtitle = excluded.subtitle,
      lat = excluded.lat,
      lng = excluded.lng,
      last_seen_at = excluded.last_seen_at,
      updated_at = excluded.updated_at`,
  ).bind(
    place.placeId,
    place.placeId,
    place.address,
    place.address.split(',')[0],
    'Salta',
    place.lat,
    place.lng,
    '[]',
    place.address.toLowerCase(),
    now,
    now,
    now,
  ).run();
}

async function readPlace(env, placeId) {
  return env.DB.prepare(
    `SELECT place_id AS placeId, formatted_address AS formattedAddress, lat, lng
     FROM google_place_details_cache WHERE place_id = ?`,
  ).bind(placeId).first();
}

async function readPlaceNear(env, lat, lng) {
  const delta = 0.002;
  const { results } = await env.DB.prepare(
    `SELECT place_id AS placeId, formatted_address AS formattedAddress, lat, lng
     FROM google_place_details_cache
     WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`,
  ).bind(lat - delta, lat + delta, lng - delta, lng + delta).all();
  let best = null;
  let bestKm = 0.15;
  for (const row of results || []) {
    const km = haversineKm(lat, lng, row.lat, row.lng);
    if (km <= bestKm) {
      bestKm = km;
      best = { ...row, distanceKm: Number(km.toFixed(3)), source: 'd1_cache' };
    }
  }
  return best;
}

async function saveSearch(env, query, suggestions) {
  const now = nowIso();
  const key = String(query || '').trim().toLowerCase();
  await env.DB.prepare(
    `INSERT INTO google_places_search_cache (query_key, suggestions, created_at, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(query_key) DO UPDATE SET suggestions = excluded.suggestions, updated_at = excluded.updated_at`,
  ).bind(key, JSON.stringify(suggestions), now, now).run();
  return key;
}

async function writeGps(env, driverId, point) {
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO driver_locations (
        driver_id, lat, lng, heading, speed_kmh, is_online, source, recorded_at, updated_at, created_at
      ) VALUES (?, ?, ?, ?, ?, 1, 'cloudflare-sim', ?, ?, ?)
      ON CONFLICT(driver_id) DO UPDATE SET
        lat = excluded.lat, lng = excluded.lng, heading = excluded.heading, speed_kmh = excluded.speed_kmh,
        is_online = 1, source = 'cloudflare-sim', recorded_at = excluded.recorded_at, updated_at = excluded.updated_at`,
    ).bind(driverId, point.lat, point.lng, point.heading || 0, point.speedKmh || 0, now, now, now),
    env.DB.prepare(
      `UPDATE drivers SET current_lat = ?, current_lng = ?, is_available = 1, updated_at = ? WHERE id = ?`,
    ).bind(point.lat, point.lng, now, driverId),
  ]);
}

async function mapSnapshot(env, tripId) {
  const { results: drivers } = await env.DB.prepare(
    `SELECT d.id AS id, d.full_name AS name, l.lat AS lat, l.lng AS lng, l.heading AS heading,
            l.speed_kmh AS speedKmh, l.updated_at AS updatedAt, l.is_online AS online
     FROM drivers d
     LEFT JOIN driver_locations l ON l.driver_id = d.id
     WHERE d.id LIKE 'sim-%' OR l.source = 'cloudflare-sim'`,
  ).all();
  const trip = tripId
    ? await env.DB.prepare(
      `SELECT id, status, dispatch_status AS dispatchStatus, driver_id AS driverId,
              origin_address AS originAddress, origin_lat AS originLat, origin_lng AS originLng,
              destination_address AS destinationAddress, destination_lat AS destinationLat, destination_lng AS destinationLng,
              price, distance_km AS distanceKm
       FROM trips WHERE id = ?`,
    ).bind(tripId).first()
    : null;
  const driver = (drivers || []).find((row) => row.id === trip?.driverId) || null;
  return {
    supabase: false,
    trip,
    driver,
    drivers: drivers || [],
  };
}

async function seedSimulation(env) {
  const now = nowIso();
  await savePlace(env, ORIGIN);
  await savePlace(env, DEST);
  const searchKey = await saveSearch(env, 'juan galvez', [
    { placeId: ORIGIN.placeId, label: ORIGIN.address },
  ]);
  const originHit = await readPlace(env, ORIGIN.placeId);
  const nearHit = await readPlaceNear(env, ORIGIN.lat + 0.0001, ORIGIN.lng);
  await env.DB.prepare(
    `INSERT INTO drivers (id, full_name, is_available, current_lat, current_lng, updated_at)
     VALUES (?, 'Charly Brown', 1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       full_name = 'Charly Brown', is_available = 1, current_lat = excluded.current_lat,
       current_lng = excluded.current_lng, updated_at = excluded.updated_at`,
  ).bind(SIM_DRIVER, ORIGIN.lat, ORIGIN.lng, now).run();
  await writeGps(env, SIM_DRIVER, { lat: ORIGIN.lat + 0.0004, lng: ORIGIN.lng + 0.0003, heading: 90, speedKmh: 0 });
  await env.DB.prepare('DELETE FROM dispatch_queue WHERE trip_id = ?').bind(SIM_TRIP).run();
  await env.DB.prepare(
    `INSERT INTO trips (
      id, driver_id, passenger_name, origin_address, origin_lat, origin_lng,
      destination_address, destination_lat, destination_lng, status, dispatch_status,
      price, distance_km, duration_minutes, created_at, status_updated_at
    ) VALUES (?, NULL, 'Pasajero de prueba', ?, ?, ?, ?, ?, ?, 'queued', 'queued', 4800, 4.8, 7, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      driver_id = NULL, status = 'queued', dispatch_status = 'queued',
      origin_lat = excluded.origin_lat, origin_lng = excluded.origin_lng,
      destination_lat = excluded.destination_lat, destination_lng = excluded.destination_lng,
      accepted_at = NULL, driver_arrived_at = NULL, started_at = NULL, pickup_at = NULL,
      completed_at = NULL, commission_amount = NULL, status_updated_at = excluded.status_updated_at`,
  ).bind(
    SIM_TRIP,
    originHit?.formattedAddress || ORIGIN.address,
    originHit.lat,
    originHit.lng,
    DEST.address,
    DEST.lat,
    DEST.lng,
    now,
    now,
  ).run();
  await env.DB.prepare(
    `INSERT INTO dispatch_queue (trip_id, queue_status, priority, enqueued_at, attempts_count, max_attempts, created_at, updated_at)
     VALUES (?, 'queued', 100, ?, 0, 8, ?, ?)
     ON CONFLICT(trip_id) DO UPDATE SET
       queue_status = 'queued', attempts_count = 0, lock_token = NULL, lock_owner = NULL,
       lock_expires_at = NULL, next_attempt_at = NULL, updated_at = excluded.updated_at`,
  ).bind(SIM_TRIP, now, now, now).run();
  return { searchKey, originHit, nearHit };
}

async function advanceTrip(env, status, extraSql, extraBinds) {
  const now = nowIso();
  await env.DB.prepare(
    `UPDATE trips SET status = ?, status_updated_at = ?, ${extraSql} WHERE id = ? AND driver_id = ?`,
  ).bind(status, now, ...extraBinds, SIM_TRIP, SIM_DRIVER).run();
}

export async function runLiveSimulation(env, dispatch) {
  await ensureLiveTables(env);
  const cache = await seedSimulation(env);
  const dispatched = await dispatch(env);
  const assigned = (dispatched.results || []).find((row) => row.tripId === SIM_TRIP);
  const points = [
    { lat: ORIGIN.lat, lng: ORIGIN.lng, heading: 20, speedKmh: 18 },
    { lat: (ORIGIN.lat + DEST.lat) / 2, lng: (ORIGIN.lng + DEST.lng) / 2, heading: 160, speedKmh: 32 },
    { lat: DEST.lat, lng: DEST.lng, heading: 180, speedKmh: 0 },
  ];
  if (assigned?.status === 'assigned_d1') {
    const now = nowIso();
    await env.DB.prepare(
      `UPDATE trips SET status = 'going_to_pickup', dispatch_status = 'accepted', accepted_at = ?, status_updated_at = ?
       WHERE id = ? AND status = 'pending' AND driver_id = ?`,
    ).bind(now, now, SIM_TRIP, SIM_DRIVER).run();
    await writeGps(env, SIM_DRIVER, points[0]);
    await env.DB.prepare(
      `UPDATE trips SET driver_arrived_at = ?, status_updated_at = ? WHERE id = ? AND status = 'going_to_pickup'`,
    ).bind(nowIso(), nowIso(), SIM_TRIP).run();
    await advanceTrip(env, 'in_progress', 'started_at = ?, pickup_at = ?', [nowIso(), nowIso()]);
    await writeGps(env, SIM_DRIVER, points[1]);
    await writeGps(env, SIM_DRIVER, points[2]);
    await env.DB.prepare(
      `UPDATE trips SET status = 'completed', completed_at = ?, commission_amount = 480, status_updated_at = ?
       WHERE id = ? AND status = 'in_progress' AND driver_id = ?`,
    ).bind(nowIso(), nowIso(), SIM_TRIP, SIM_DRIVER).run();
  }
  const map = await mapSnapshot(env, SIM_TRIP);
  return {
    ok: assigned?.status === 'assigned_d1' && map.trip?.status === 'completed',
    supabase: false,
    simulated: true,
    cache: {
      searchKey: cache.searchKey,
      origin: cache.originHit,
      nearby: cache.nearHit,
      source: 'd1_cache',
    },
    dispatch: assigned || null,
    gps: points,
    map,
  };
}

export async function handleCfLive(request, env, dispatch) {
  if (env.CRON_TARGET !== 'cloudflare') return refused();
  const url = new URL(request.url);
  try {
    await ensureLiveTables(env);
    if (request.method === 'POST' && url.pathname === '/cf/sim/run') {
      return json(await runLiveSimulation(env, dispatch));
    }
    if (request.method === 'POST' && url.pathname === '/cf/gps') {
      const body = await request.json().catch(() => null);
      const driverId = String(body?.driverId || '');
      const lat = Number(body?.lat);
      const lng = Number(body?.lng);
      if (!driverId.startsWith('sim-') || !Number.isFinite(lat) || !Number.isFinite(lng)) {
        return json({ ok: false, message: 'El GPS simulado solo acepta choferes sim-' }, 400);
      }
      await writeGps(env, driverId, { lat, lng, heading: Number(body?.heading) || 0, speedKmh: Number(body?.speedKmh) || 0 });
      return json({ ok: true, supabase: false, driverId, lat, lng });
    }
    if (request.method === 'GET' && url.pathname === '/cf/map') {
      return json({ ok: true, ...(await mapSnapshot(env, url.searchParams.get('tripId'))) });
    }
    if (request.method === 'GET' && url.pathname === '/cf/address-cache') {
      const placeId = url.searchParams.get('placeId');
      const lat = Number(url.searchParams.get('lat'));
      const lng = Number(url.searchParams.get('lng'));
      const place = placeId ? await readPlace(env, placeId) : null;
      const nearby = Number.isFinite(lat) && Number.isFinite(lng) ? await readPlaceNear(env, lat, lng) : null;
      return json({ ok: true, supabase: false, place, nearby });
    }
    if (request.method === 'POST' && url.pathname === '/cf/address-cache') {
      const body = await request.json().catch(() => null);
      const placeId = String(body?.placeId || '');
      if (!placeId.startsWith('google:sim-')) {
        return json({ ok: false, message: 'La caché simulada solo acepta placeId google:sim-' }, 400);
      }
      await savePlace(env, {
        placeId,
        address: String(body?.address || ''),
        lat: Number(body?.lat),
        lng: Number(body?.lng),
      });
      return json({ ok: true, supabase: false, place: await readPlace(env, placeId) });
    }
    return json({ ok: false, message: 'No encontrado' }, 404);
  } catch (error) {
    return json({
      ok: false,
      supabase: false,
      simulated: true,
      message: String(error?.message || 'La simulación no pudo escribir en D1').slice(0, 300),
    }, 500);
  }
}
