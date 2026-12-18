-- Mkulima AI Phase 3: Media, Document Intelligence, Coding & Real-Time Voice

CREATE TABLE IF NOT EXISTS "mk_files" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "conversation_id" UUID,
  "filename" VARCHAR(255) NOT NULL,
  "mime_type" VARCHAR(120) NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "storage_key" VARCHAR(512) NOT NULL,
  "sha256" VARCHAR(64) NOT NULL,
  "extracted_text" TEXT,
  "scan_status" VARCHAR(32) NOT NULL DEFAULT 'clean',
  "metadata" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_files_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_files_storage_key_key"
  ON "mk_files"("storage_key");
CREATE INDEX IF NOT EXISTS "mk_files_user_created_idx"
  ON "mk_files"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_files_conv_idx"
  ON "mk_files"("conversation_id");

CREATE TABLE IF NOT EXISTS "mk_generations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "conversation_id" UUID,
  "task_id" UUID,
  "media_type" VARCHAR(16) NOT NULL,
  "provider" VARCHAR(50) NOT NULL,
  "model" VARCHAR(100) NOT NULL,
  "provider_job_id" VARCHAR(180),
  "prompt" TEXT NOT NULL,
  "status" VARCHAR(24) NOT NULL DEFAULT 'queued',
  "output_url" TEXT,
  "file_id" UUID,
  "reservation_id" UUID,
  "billing_record_id" UUID,
  "error_message" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_generations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_generations_user_created_idx"
  ON "mk_generations"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_generations_status_updated_idx"
  ON "mk_generations"("status", "updated_at");
CREATE INDEX IF NOT EXISTS "mk_generations_provider_job_idx"
  ON "mk_generations"("provider_job_id");

CREATE TABLE IF NOT EXISTS "mk_voice_sessions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "conversation_id" UUID,
  "provider" VARCHAR(50) NOT NULL,
  "model" VARCHAR(100) NOT NULL,
  "status" VARCHAR(24) NOT NULL DEFAULT 'active',
  "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ended_at" TIMESTAMPTZ(6),
  "duration_seconds" INTEGER NOT NULL DEFAULT 0,
  "reservation_id" UUID,
  "allocated_limit_minor" BIGINT NOT NULL DEFAULT 0,
  "settled_minor" BIGINT NOT NULL DEFAULT 0,
  "warning_sent" BOOLEAN NOT NULL DEFAULT false,
  "transcript_json" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_voice_sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_voice_sessions_user_created_idx"
  ON "mk_voice_sessions"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_voice_sessions_status_updated_idx"
  ON "mk_voice_sessions"("status", "updated_at");
CREATE INDEX IF NOT EXISTS "mk_voice_sessions_conv_idx"
  ON "mk_voice_sessions"("conversation_id");

-- Seed separate Phase 3 provider pricing rules (never misclassified as Grok text costs)
-- For unit-based providers, input_per_million_usd / output_per_million_usd store the USD unit price:
--   xai-image / grok-2-image:          USD per generated image ($0.07)
--   xai-video / grok-imagine-video:    USD per generated video ($0.50)
--   xai-voice-realtime / grok-voice-realtime: USD per voice minute ($0.05)
--   xai-search / grok-live-search:     USD per live search invocation ($0.005)
INSERT INTO "mk_provider_pricing" (
  "provider", "model", "input_per_million_usd", "cached_input_per_million_usd",
  "output_per_million_usd", "service_fee_rate", "is_active"
)
VALUES
  ('xai-image', 'grok-2-image', 0.07000000, NULL, 0.07000000, 0.2000, true),
  ('xai-video', 'grok-imagine-video', 0.50000000, NULL, 0.50000000, 0.2000, true),
  ('xai-voice-realtime', 'grok-voice-realtime', 0.05000000, NULL, 0.05000000, 0.2000, true),
  ('xai-search', 'grok-live-search', 0.00500000, NULL, 0.00500000, 0.2000, true)
ON CONFLICT ("provider", "model") DO NOTHING;
