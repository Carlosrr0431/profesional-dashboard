-- Esquema inicial copiado desde Supabase. Volver a ejecutarlo borra los datos de estas tablas.

DROP TABLE IF EXISTS "driver_applicant_documents";

CREATE TABLE "driver_applicant_documents" (
  "id" TEXT,
  "applicant_id" TEXT,
  "doc_key" TEXT,
  "storage_path" TEXT,
  "file_name" TEXT,
  "mime_type" TEXT,
  "created_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "whatsapp_send_throttle";

CREATE TABLE "whatsapp_send_throttle" (
  "id" INTEGER,
  "last_sent_at" TEXT,
  "interval_ms" INTEGER,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "passenger_otp_codes";

CREATE TABLE "passenger_otp_codes" (
  "id" TEXT,
  "phone" TEXT,
  "code" TEXT,
  "attempts" INTEGER,
  "expires_at" TEXT,
  "verified_at" TEXT,
  "created_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "dispatch_queue";

CREATE TABLE "dispatch_queue" (
  "trip_id" TEXT,
  "passenger_phone" TEXT,
  "queue_status" TEXT,
  "priority" INTEGER,
  "enqueued_at" TEXT,
  "next_attempt_at" TEXT,
  "attempts_count" INTEGER,
  "max_attempts" INTEGER,
  "last_attempt_at" TEXT,
  "lock_token" TEXT,
  "lock_owner" TEXT,
  "lock_acquired_at" TEXT,
  "lock_expires_at" TEXT,
  "selected_driver_id" TEXT,
  "selected_distance_km" REAL,
  "selected_score" REAL,
  "last_error_code" TEXT,
  "last_error" TEXT,
  "metadata" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("trip_id")
);

DROP TABLE IF EXISTS "whatsapp_conversations";

CREATE TABLE "whatsapp_conversations" (
  "id" TEXT,
  "phone" TEXT,
  "push_name" TEXT,
  "status" TEXT,
  "is_collecting" INTEGER,
  "pending_messages" TEXT,
  "accumulation_started_at" TEXT,
  "processing_started_at" TEXT,
  "context" TEXT,
  "last_trip_id" TEXT,
  "last_incoming_at" TEXT,
  "last_processed_at" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "bulk_whatsapp_throttle";

CREATE TABLE "bulk_whatsapp_throttle" (
  "id" INTEGER,
  "last_sent_at" TEXT,
  "interval_ms" INTEGER,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "google_places_poi_cache";

CREATE TABLE "google_places_poi_cache" (
  "place_id" TEXT,
  "title" TEXT,
  "subtitle" TEXT,
  "formatted_address" TEXT,
  "lat" REAL,
  "lng" REAL,
  "types" TEXT,
  "updated_at" TEXT,
  "search_text" TEXT,
  PRIMARY KEY ("place_id")
);

DROP TABLE IF EXISTS "google_place_details_cache";

CREATE TABLE "google_place_details_cache" (
  "id" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  "last_seen_at" TEXT,
  "place_id" TEXT,
  "formatted_address" TEXT,
  "title" TEXT,
  "subtitle" TEXT,
  "lat" REAL,
  "lng" REAL,
  "types" TEXT,
  "search_text" TEXT,
  PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS google_place_details_cache_place_id ON google_place_details_cache (place_id);

DROP TABLE IF EXISTS "driver_ratings";

CREATE TABLE "driver_ratings" (
  "id" TEXT,
  "trip_id" TEXT,
  "driver_id" TEXT,
  "passenger_phone" TEXT,
  "stars" INTEGER,
  "comment" TEXT,
  "created_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "sms_send_throttle";

CREATE TABLE "sms_send_throttle" (
  "id" INTEGER,
  "last_sent_at" TEXT,
  "interval_ms" INTEGER,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "passenger_ratings";

CREATE TABLE "passenger_ratings" (
  "id" TEXT,
  "trip_id" TEXT,
  "driver_id" TEXT,
  "passenger_phone" TEXT,
  "stars" INTEGER,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "driver_applicant_sessions";

CREATE TABLE "driver_applicant_sessions" (
  "token" TEXT,
  "applicant_id" TEXT,
  "expires_at" TEXT,
  "created_at" TEXT,
  PRIMARY KEY ("token")
);

DROP TABLE IF EXISTS "commission_accumulation_log";

CREATE TABLE "commission_accumulation_log" (
  "id" TEXT,
  "driver_id" TEXT,
  "trip_id" TEXT,
  "commission_amount" REAL,
  "accumulated_at" TEXT,
  "status" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "tariff_windows";

CREATE TABLE "tariff_windows" (
  "id" TEXT,
  "channel" TEXT,
  "start_minute" INTEGER,
  "end_minute" INTEGER,
  "per_km" REAL,
  "base" REAL,
  "commission_percent" REAL,
  "enabled" INTEGER,
  "created_at" TEXT,
  "updated_at" TEXT,
  "schedule_kind" TEXT,
  "weekdays" TEXT,
  "specific_date" TEXT,
  "label" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "idempotency_keys";

CREATE TABLE "idempotency_keys" (
  "key" TEXT,
  "scope" TEXT,
  "request_hash" TEXT,
  "status" TEXT,
  "response_payload" TEXT,
  "first_seen_at" TEXT,
  "last_seen_at" TEXT,
  "expires_at" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("key")
);

DROP TABLE IF EXISTS "trips";

CREATE TABLE "trips" (
  "id" TEXT,
  "driver_id" TEXT,
  "passenger_name" TEXT,
  "passenger_phone" TEXT,
  "origin_address" TEXT,
  "origin_lat" REAL,
  "origin_lng" REAL,
  "destination_address" TEXT,
  "destination_lat" REAL,
  "destination_lng" REAL,
  "status" TEXT,
  "price" REAL,
  "distance_km" REAL,
  "duration_minutes" INTEGER,
  "notes" TEXT,
  "cancel_reason" TEXT,
  "assigned_at" TEXT,
  "accepted_at" TEXT,
  "pickup_at" TEXT,
  "started_at" TEXT,
  "completed_at" TEXT,
  "created_at" TEXT,
  "commission_amount" REAL,
  "tracking_token" TEXT,
  "wa_notified_at" TEXT,
  "wa_context" TEXT,
  "dispatch_status" TEXT,
  "dispatch_attempts" INTEGER,
  "dispatch_token" TEXT,
  "next_dispatch_at" TEXT,
  "status_updated_at" TEXT,
  "row_version" INTEGER,
  "scheduled_for" TEXT,
  "completion_summary_sent_at" TEXT,
  "waypoints" TEXT,
  "driver_arrived_at" TEXT,
  "wait_ended_at" TEXT,
  "wait_fee_per_minute" REAL,
  "wait_minutes" INTEGER,
  "wait_fee_amount" REAL,
  "wait_prior_debt" REAL,
  "wait_debt_applied" REAL,
  "wait_fee_settled" INTEGER,
  "passenger_rating" INTEGER,
  "notes_updated_at" TEXT,
  "next_after_trip_id" TEXT,
  "next_trip_offered_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "voice_messages";

CREATE TABLE "voice_messages" (
  "id" TEXT,
  "driver_id" TEXT,
  "sender_type" TEXT,
  "audio_url" TEXT,
  "duration_seconds" INTEGER,
  "is_played" INTEGER,
  "created_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "whatsapp_line_throttle";

CREATE TABLE "whatsapp_line_throttle" (
  "agent_code" TEXT,
  "last_sent_at" TEXT,
  "interval_ms" INTEGER,
  "updated_at" TEXT,
  PRIMARY KEY ("agent_code")
);

DROP TABLE IF EXISTS "geocode_error_logs";

CREATE TABLE "geocode_error_logs" (
  "id" TEXT,
  "created_at" TEXT,
  "last_seen_at" TEXT,
  "occurrence_count" INTEGER,
  "place_id" TEXT,
  "formatted_address" TEXT,
  "title" TEXT,
  "subtitle" TEXT,
  "address" TEXT,
  "request_path" TEXT,
  "error_message" TEXT,
  "http_status" INTEGER,
  "resolved" INTEGER,
  "resolved_at" TEXT,
  "resolved_note" TEXT,
  "search_fingerprint" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "driver_applicant_notifications";

CREATE TABLE "driver_applicant_notifications" (
  "id" TEXT,
  "applicant_id" TEXT,
  "message" TEXT,
  "read_at" TEXT,
  "created_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "passenger_devices";

CREATE TABLE "passenger_devices" (
  "phone" TEXT,
  "push_token" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("phone")
);

DROP TABLE IF EXISTS "settings";

CREATE TABLE "settings" (
  "key" TEXT,
  "value" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("key")
);

DROP TABLE IF EXISTS "driver_status";

CREATE TABLE "driver_status" (
  "driver_id" TEXT,
  "presence_status" TEXT,
  "is_available" INTEGER,
  "busy_trip_id" TEXT,
  "active_dispatch_token" TEXT,
  "accept_timeout_at" TEXT,
  "reliability_score" REAL,
  "last_heartbeat_at" TEXT,
  "updated_at" TEXT,
  "created_at" TEXT,
  PRIMARY KEY ("driver_id")
);

DROP TABLE IF EXISTS "trip_dispatch_offers";

CREATE TABLE "trip_dispatch_offers" (
  "id" TEXT,
  "trip_id" TEXT,
  "driver_id" TEXT,
  "status" TEXT,
  "offered_at" TEXT,
  "resolved_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "whatsapp_chat_messages";

CREATE TABLE "whatsapp_chat_messages" (
  "id" TEXT,
  "chat_id" TEXT,
  "phone" TEXT,
  "direction" TEXT,
  "body" TEXT,
  "message_type" TEXT,
  "media_url" TEXT,
  "media_mime" TEXT,
  "file_name" TEXT,
  "wa_message_id" TEXT,
  "from_me" INTEGER,
  "source" TEXT,
  "created_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "whatsapp_chats";

CREATE TABLE "whatsapp_chats" (
  "id" TEXT,
  "phone" TEXT,
  "name" TEXT,
  "last_message" TEXT,
  "last_message_at" TEXT,
  "unread_count" INTEGER,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "trip_dispatch_attempts";

CREATE TABLE "trip_dispatch_attempts" (
  "id" INTEGER,
  "trip_id" TEXT,
  "attempt_no" INTEGER,
  "dispatch_token" TEXT,
  "queue_claimed_at" TEXT,
  "driver_selected_at" TEXT,
  "notified_at" TEXT,
  "finished_at" TEXT,
  "selected_driver_id" TEXT,
  "selected_distance_km" REAL,
  "selected_score" REAL,
  "search_elapsed_ms" INTEGER,
  "expansion_step" INTEGER,
  "search_radii" TEXT,
  "candidate_count" INTEGER,
  "result" TEXT,
  "failure_reason" TEXT,
  "metadata" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "passenger_rating_stats";

CREATE TABLE "passenger_rating_stats" (
  "passenger_phone" TEXT,
  "rating" REAL,
  "rating_count" INTEGER,
  "rating_star_1" INTEGER,
  "rating_star_2" INTEGER,
  "rating_star_3" INTEGER,
  "rating_star_4" INTEGER,
  "rating_star_5" INTEGER,
  "updated_at" TEXT,
  PRIMARY KEY ("passenger_phone")
);

DROP TABLE IF EXISTS "google_places_search_cache";

CREATE TABLE "google_places_search_cache" (
  "query_key" TEXT,
  "suggestions" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("query_key")
);

DROP TABLE IF EXISTS "worker_locks";

CREATE TABLE "worker_locks" (
  "lock_key" TEXT,
  "owner" TEXT,
  "lock_token" TEXT,
  "acquired_at" TEXT,
  "expires_at" TEXT,
  "metadata" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("lock_key")
);

DROP TABLE IF EXISTS "dispatcher_messages";

CREATE TABLE "dispatcher_messages" (
  "id" TEXT,
  "driver_id" TEXT,
  "message" TEXT,
  "type" TEXT,
  "is_read" INTEGER,
  "created_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "demand_pings";

CREATE TABLE "demand_pings" (
  "trip_id" TEXT,
  "touched_at" TEXT,
  PRIMARY KEY ("trip_id")
);

DROP TABLE IF EXISTS "drivers";

CREATE TABLE "drivers" (
  "id" TEXT,
  "user_id" TEXT,
  "full_name" TEXT,
  "phone" TEXT,
  "photo_url" TEXT,
  "vehicle_brand" TEXT,
  "vehicle_model" TEXT,
  "vehicle_plate" TEXT,
  "vehicle_color" TEXT,
  "vehicle_photo_url" TEXT,
  "license_expiry" TEXT,
  "is_available" INTEGER,
  "current_lat" REAL,
  "current_lng" REAL,
  "rating" REAL,
  "total_trips" INTEGER,
  "total_km" REAL,
  "push_token" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  "vehicle_type" TEXT,
  "driver_number" INTEGER,
  "pending_commission" REAL,
  "last_commission_payment_at" TEXT,
  "role" TEXT,
  "owner_id" TEXT,
  "gps_simulation_active" INTEGER,
  "phone_normalized" TEXT,
  "auth_email" TEXT,
  "password_initialized" INTEGER,
  "is_assigned_driver" INTEGER,
  "vehicle_operator_id" TEXT,
  "commission_debt_since_at" TEXT,
  "commission_blocked" INTEGER,
  "billing_mode" TEXT,
  "rating_count" INTEGER,
  "rating_star_1" INTEGER,
  "rating_star_2" INTEGER,
  "rating_star_3" INTEGER,
  "rating_star_4" INTEGER,
  "rating_star_5" INTEGER,
  "login_email" TEXT,
  "email_user_id" TEXT,
  "email_password_initialized" INTEGER,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "sms_outbound_queue";

CREATE TABLE "sms_outbound_queue" (
  "id" TEXT,
  "campaign_id" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  "channel" TEXT,
  "phone_local" TEXT,
  "body" TEXT,
  "body_hash" TEXT,
  "image_url" TEXT,
  "status" TEXT,
  "skip_reason" TEXT,
  "available_at" TEXT,
  "claimed_at" TEXT,
  "claimed_by" TEXT,
  "sent_at" TEXT,
  "gateway_message_id" TEXT,
  "last_error" TEXT,
  "attempts" INTEGER,
  "max_attempts" INTEGER,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "whatsapp_outbound_queue";

CREATE TABLE "whatsapp_outbound_queue" (
  "id" TEXT,
  "agent_code" TEXT,
  "dest" TEXT,
  "kind" TEXT,
  "payload" TEXT,
  "priority" INTEGER,
  "status" TEXT,
  "attempts" INTEGER,
  "max_attempts" INTEGER,
  "available_at" TEXT,
  "claimed_at" TEXT,
  "claimed_by" TEXT,
  "sent_at" TEXT,
  "message_id" TEXT,
  "last_error" TEXT,
  "meta" TEXT,
  "dedup_key" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "google_places_usage";

CREATE TABLE "google_places_usage" (
  "period" TEXT,
  "call_count" INTEGER,
  "updated_at" TEXT,
  PRIMARY KEY ("period")
);

DROP TABLE IF EXISTS "service_zones";

CREATE TABLE "service_zones" (
  "id" TEXT,
  "name" TEXT,
  "color" TEXT,
  "coordinates" TEXT,
  "is_active" INTEGER,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "commission_payments";

CREATE TABLE "commission_payments" (
  "id" TEXT,
  "driver_id" TEXT,
  "amount" REAL,
  "notes" TEXT,
  "created_at" TEXT,
  "payment_source" TEXT,
  "paypertic_id" TEXT,
  "external_transaction_id" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "trip_whatsapp_messages";

CREATE TABLE "trip_whatsapp_messages" (
  "id" TEXT,
  "trip_id" TEXT,
  "conversation_id" TEXT,
  "whatsapp_message_id" TEXT,
  "direction" TEXT,
  "message_type" TEXT,
  "body" TEXT,
  "created_at" TEXT,
  "copied_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "trip_chat_messages";

CREATE TABLE "trip_chat_messages" (
  "id" TEXT,
  "trip_id" TEXT,
  "sender_role" TEXT,
  "message_type" TEXT,
  "body" TEXT,
  "audio_url" TEXT,
  "audio_duration_seconds" INTEGER,
  "client_id" TEXT,
  "created_at" TEXT,
  "seen_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "driver_applicant_email_codes";

CREATE TABLE "driver_applicant_email_codes" (
  "id" TEXT,
  "email" TEXT,
  "code" TEXT,
  "attempts" INTEGER,
  "expires_at" TEXT,
  "verified_at" TEXT,
  "created_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "driver_applicants";

CREATE TABLE "driver_applicants" (
  "id" TEXT,
  "phone" TEXT,
  "first_name" TEXT,
  "last_name" TEXT,
  "email" TEXT,
  "dni" TEXT,
  "vehicle_kind" TEXT,
  "vehicle_year" INTEGER,
  "vehicle_cc" INTEGER,
  "status" TEXT,
  "submitted_at" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "driver_penalties";

CREATE TABLE "driver_penalties" (
  "id" INTEGER,
  "driver_id" TEXT,
  "trip_id" TEXT,
  "reason" TEXT,
  "penalty_points" REAL,
  "penalty_km" REAL,
  "starts_at" TEXT,
  "expires_at" TEXT,
  "active" INTEGER,
  "metadata" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "passenger_auth_sessions";

CREATE TABLE "passenger_auth_sessions" (
  "id" TEXT,
  "phone" TEXT,
  "token" TEXT,
  "expires_at" TEXT,
  "created_at" TEXT,
  "push_token" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "pinned_addresses";

CREATE TABLE "pinned_addresses" (
  "id" TEXT,
  "title" TEXT,
  "lat" REAL,
  "lng" REAL,
  "created_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "trip_tracking";

CREATE TABLE "trip_tracking" (
  "id" TEXT,
  "trip_id" TEXT,
  "driver_id" TEXT,
  "lat" REAL,
  "lng" REAL,
  "speed" REAL,
  "heading" REAL,
  "recorded_at" TEXT,
  PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS trip_tracking_trip_recorded ON trip_tracking (trip_id, recorded_at);

DROP TABLE IF EXISTS "hot_zones";

CREATE TABLE "hot_zones" (
  "id" TEXT,
  "name" TEXT,
  "color" TEXT,
  "coordinates" TEXT,
  "fare_surcharge_percent" REAL,
  "is_active" INTEGER,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "whatsapp_messages";

CREATE TABLE "whatsapp_messages" (
  "id" TEXT,
  "conversation_id" TEXT,
  "external_message_id" TEXT,
  "direction" TEXT,
  "message_type" TEXT,
  "content" TEXT,
  "media_url" TEXT,
  "transcription" TEXT,
  "raw_payload" TEXT,
  "created_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "trip_dispatch_queue";

CREATE TABLE "trip_dispatch_queue" (
  "trip_id" TEXT,
  "passenger_phone" TEXT,
  "queued_at" TEXT,
  "next_attempt_at" TEXT,
  "attempt_count" INTEGER,
  "queue_status" TEXT,
  "lock_token" TEXT,
  "locked_by" TEXT,
  "locked_at" TEXT,
  "lock_expires_at" TEXT,
  "last_error" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("trip_id")
);

DROP TABLE IF EXISTS "driver_locations";

CREATE TABLE "driver_locations" (
  "driver_id" TEXT,
  "lat" REAL,
  "lng" REAL,
  "speed" REAL,
  "heading" REAL,
  "is_online" INTEGER,
  "updated_at" TEXT,
  "accuracy_m" REAL,
  "speed_kmh" REAL,
  "source" TEXT,
  "recorded_at" TEXT,
  "created_at" TEXT,
  PRIMARY KEY ("driver_id")
);

DROP TABLE IF EXISTS "sms_campaigns";

CREATE TABLE "sms_campaigns" (
  "id" TEXT,
  "created_at" TEXT,
  "created_by" TEXT,
  "created_by_email" TEXT,
  "status" TEXT,
  "channel" TEXT,
  "body" TEXT,
  "link" TEXT,
  "image_url" TEXT,
  "composed_text" TEXT,
  "body_hash" TEXT,
  "recipient_count" INTEGER,
  "queued_count" INTEGER,
  "skipped_count" INTEGER,
  "respect_quiet_hours" INTEGER,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "trip_events";

CREATE TABLE "trip_events" (
  "id" INTEGER,
  "event_id" TEXT,
  "source" TEXT,
  "source_event_key" TEXT,
  "trip_id" TEXT,
  "event_type" TEXT,
  "payload" TEXT,
  "processed" INTEGER,
  "processed_at" TEXT,
  "duplicate_count" INTEGER,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "notifications";

CREATE TABLE "notifications" (
  "id" INTEGER,
  "dedupe_key" TEXT,
  "trip_id" TEXT,
  "driver_id" TEXT,
  "passenger_phone" TEXT,
  "channel" TEXT,
  "status" TEXT,
  "template_key" TEXT,
  "payload" TEXT,
  "provider_message_id" TEXT,
  "provider_response" TEXT,
  "attempt_count" INTEGER,
  "max_attempts" INTEGER,
  "next_attempt_at" TEXT,
  "sent_at" TEXT,
  "acknowledged_at" TEXT,
  "last_error" TEXT,
  "created_at" TEXT,
  "updated_at" TEXT,
  PRIMARY KEY ("id")
);

DROP TABLE IF EXISTS "passenger_wait_debts";

CREATE TABLE "passenger_wait_debts" (
  "id" TEXT,
  "passenger_phone" TEXT,
  "amount" REAL,
  "source_trip_id" TEXT,
  "settled_trip_id" TEXT,
  "created_at" TEXT,
  "settled_at" TEXT,
  PRIMARY KEY ("id")
);