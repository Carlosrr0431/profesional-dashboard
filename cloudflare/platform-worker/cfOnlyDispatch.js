import { pickNearestDriver } from '../../src/lib/cfOnlyDispatch.js';

const RADII_KM = [1, 2];
const LOCK_SECONDS = 25;
const RETRY_SECONDS = 20;

function isoIn(seconds) {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

async function claimTrip(env, tripId, now) {
  const token = crypto.randomUUID();
  const expires = isoIn(LOCK_SECONDS);
  const result = await env.DB.prepare(
    `UPDATE dispatch_queue
     SET queue_status = 'claimed',
         lock_token = ?,
         lock_owner = 'cloudflare-only',
         lock_acquired_at = ?,
         lock_expires_at = ?,
         attempts_count = COALESCE(attempts_count, 0) + 1,
         last_attempt_at = ?,
         updated_at = ?
     WHERE trip_id = ? AND queue_status = 'queued'`,
  ).bind(token, now, expires, now, now, tripId).run();
  if (!result.meta?.changes) return null;
  return token;
}

async function releaseClaim(env, tripId, token, now, errorCode) {
  await env.DB.prepare(
    `UPDATE dispatch_queue
     SET queue_status = 'queued',
         lock_token = NULL,
         lock_owner = NULL,
         lock_acquired_at = NULL,
         lock_expires_at = NULL,
         next_attempt_at = ?,
         last_error_code = ?,
         updated_at = ?
     WHERE trip_id = ? AND lock_token = ? AND queue_status = 'claimed'`,
  ).bind(isoIn(RETRY_SECONDS), errorCode, now, tripId, token).run();
}

async function finishClaim(env, tripId, token) {
  await env.DB.prepare(
    `DELETE FROM dispatch_queue WHERE trip_id = ? AND lock_token = ? AND queue_status = 'claimed'`,
  ).bind(tripId, token).run();
}

export async function runCfOnlyDispatch(env) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE dispatch_queue
     SET queue_status = 'queued', lock_token = NULL, lock_owner = NULL,
         lock_acquired_at = NULL, lock_expires_at = NULL, updated_at = ?
     WHERE queue_status = 'claimed' AND lock_expires_at IS NOT NULL AND lock_expires_at <= ?`,
  ).bind(now, now).run();

  const { results: queued } = await env.DB.prepare(
    `SELECT dq.trip_id AS tripId, t.origin_lat AS originLat, t.origin_lng AS originLng
     FROM dispatch_queue dq
     JOIN trips t ON t.id = dq.trip_id
     WHERE dq.queue_status = 'queued'
       AND (dq.next_attempt_at IS NULL OR dq.next_attempt_at <= ?)
       AND COALESCE(dq.attempts_count, 0) < COALESCE(dq.max_attempts, 8)
       AND t.status = 'queued'
     ORDER BY COALESCE(dq.priority, 100), dq.enqueued_at
     LIMIT 20`,
  ).bind(now).all();

  const { results: drivers } = await env.DB.prepare(
    `SELECT d.id AS id,
            COALESCE(l.lat, d.current_lat) AS lat,
            COALESCE(l.lng, d.current_lng) AS lng,
            CASE WHEN busy.driver_id IS NULL THEN 0 ELSE 1 END AS busy
     FROM drivers d
     LEFT JOIN driver_locations l ON l.driver_id = d.id
     LEFT JOIN (
       SELECT DISTINCT driver_id FROM trips
       WHERE status IN ('pending', 'accepted', 'going_to_pickup', 'in_progress')
         AND driver_id IS NOT NULL
     ) busy ON busy.driver_id = d.id
     WHERE l.is_online = 1 OR d.is_available = 1`,
  ).all();

  const pool = (drivers || []).map((driver) => ({
    id: driver.id,
    lat: driver.lat,
    lng: driver.lng,
    busy: Number(driver.busy) === 1,
  }));

  const results = [];
  for (const trip of queued || []) {
    const token = await claimTrip(env, trip.tripId, now);
    if (!token) continue;
    const choice = pickNearestDriver(pool, trip.originLat, trip.originLng, RADII_KM);
    if (!choice.driverId) {
      await releaseClaim(env, trip.tripId, token, now, 'no_driver_available');
      results.push({ tripId: trip.tripId, status: 'no_driver_available', nearestKm: choice.nearestKm, notified: false });
      continue;
    }
    const assigned = await env.DB.prepare(
      `UPDATE trips
       SET status = 'pending', driver_id = ?, dispatch_status = 'pending',
           status_updated_at = ?, assigned_at = ?
       WHERE id = ? AND status = 'queued'`,
    ).bind(choice.driverId, now, now, trip.tripId).run();
    if (!assigned.meta?.changes) {
      await releaseClaim(env, trip.tripId, token, now, 'trip_not_queued');
      results.push({ tripId: trip.tripId, status: 'skipped', notified: false });
      continue;
    }
    const chosen = pool.find((driver) => driver.id === choice.driverId);
    if (chosen) chosen.busy = true;
    await finishClaim(env, trip.tripId, token);
    results.push({
      tripId: trip.tripId,
      status: 'assigned_d1',
      driverId: choice.driverId,
      distanceKm: Number(choice.distanceKm.toFixed(3)),
      radiusKm: choice.radiusKm,
      notified: false,
    });
  }

  return {
    ok: true,
    supabase: false,
    notified: false,
    claimed: results.length,
    assigned: results.filter((row) => row.status === 'assigned_d1').length,
    noDriver: results.filter((row) => row.status === 'no_driver_available').length,
    results,
  };
}

export async function readCfOnlyQueues(env) {
  const whatsapp = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM whatsapp_outbound_queue WHERE status IN ('queued', 'pending', 'retry')`,
  ).first();
  const sms = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM sms_outbound_queue WHERE status IN ('queued', 'pending', 'retry')`,
  ).first();
  return {
    ok: true,
    supabase: false,
    sent: false,
    whatsappPending: Number(whatsapp?.total || 0),
    smsPending: Number(sms?.total || 0),
  };
}
