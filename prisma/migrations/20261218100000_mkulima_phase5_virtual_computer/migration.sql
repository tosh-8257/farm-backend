-- Mkulima AI Phase 5: Persistent Virtual Computer (Vultr API v2)

CREATE TABLE IF NOT EXISTS "mk_computers" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "status" VARCHAR(32) NOT NULL DEFAULT 'stopped',
  "provider" VARCHAR(40) NOT NULL DEFAULT 'vultr',
  "provider_instance_id" VARCHAR(128),
  "provider_ip" VARCHAR(64),
  "region" VARCHAR(40) NOT NULL DEFAULT 'jnb',
  "plan" VARCHAR(60) NOT NULL DEFAULT 'vc2-2c-4gb',
  "cpu_cores" INTEGER NOT NULL DEFAULT 2,
  "ram_mb" INTEGER NOT NULL DEFAULT 4096,
  "storage_limit_gb" INTEGER NOT NULL DEFAULT 20,
  "storage_used_mb" INTEGER NOT NULL DEFAULT 0,
  "persistent_volume_id" VARCHAR(128),
  "control_mode" VARCHAR(24) NOT NULL DEFAULT 'manual',
  "last_active_at" TIMESTAMPTZ(6),
  "suspended_reason" VARCHAR(80),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_computers_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_computers_user_created_idx"
  ON "mk_computers"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_computers_status_updated_idx"
  ON "mk_computers"("status", "updated_at");
CREATE INDEX IF NOT EXISTS "mk_computers_provider_instance_idx"
  ON "mk_computers"("provider_instance_id");

CREATE TABLE IF NOT EXISTS "mk_computer_sessions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "computer_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "status" VARCHAR(32) NOT NULL DEFAULT 'active',
  "control_mode" VARCHAR(24) NOT NULL DEFAULT 'manual',
  "viewer_url" VARCHAR(512),
  "session_token_hash" VARCHAR(128) NOT NULL,
  "reservation_id" UUID,
  "allocated_limit_minor" BIGINT NOT NULL DEFAULT 0,
  "settled_minor" BIGINT NOT NULL DEFAULT 0,
  "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ended_at" TIMESTAMPTZ(6),
  "duration_seconds" INTEGER NOT NULL DEFAULT 0,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_computer_sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_computer_sessions_comp_created_idx"
  ON "mk_computer_sessions"("computer_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_computer_sessions_user_status_idx"
  ON "mk_computer_sessions"("user_id", "status");

CREATE TABLE IF NOT EXISTS "mk_computer_storage" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "computer_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "volume_id" VARCHAR(128),
  "file_path" VARCHAR(512) NOT NULL,
  "size_bytes" BIGINT NOT NULL DEFAULT 0,
  "mime_type" VARCHAR(120) NOT NULL DEFAULT 'application/octet-stream',
  "sha256" VARCHAR(64),
  "content_text" TEXT,
  "preserved_on_suspend" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_computer_storage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_computer_storage_comp_path_key"
  ON "mk_computer_storage"("computer_id", "file_path");
CREATE INDEX IF NOT EXISTS "mk_computer_storage_user_comp_idx"
  ON "mk_computer_storage"("user_id", "computer_id");

CREATE TABLE IF NOT EXISTS "mk_computer_usage" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "computer_id" UUID NOT NULL,
  "session_id" UUID,
  "user_id" UUID NOT NULL,
  "runtime_seconds" INTEGER NOT NULL DEFAULT 0,
  "cpu_seconds" INTEGER NOT NULL DEFAULT 0,
  "storage_mb_hours" DECIMAL(20, 4) NOT NULL DEFAULT 0,
  "provider_cost_minor" BIGINT NOT NULL DEFAULT 0,
  "service_fee_minor" BIGINT NOT NULL DEFAULT 0,
  "customer_charge_minor" BIGINT NOT NULL DEFAULT 0,
  "billing_record_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_computer_usage_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_computer_usage_comp_created_idx"
  ON "mk_computer_usage"("computer_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_computer_usage_user_created_idx"
  ON "mk_computer_usage"("user_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "mk_computer_audit_logs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "computer_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "actor" VARCHAR(24) NOT NULL,
  "action" VARCHAR(80) NOT NULL,
  "details_json" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_computer_audit_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_computer_audit_comp_created_idx"
  ON "mk_computer_audit_logs"("computer_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_computer_audit_user_created_idx"
  ON "mk_computer_audit_logs"("user_id", "created_at" DESC);

-- Seed separate Phase 5 Vultr virtual computer pricing rules (never misclassified as Grok text costs)
--   vultr / vultr-computer-runtime:  USD per compute minute ($0.002/min)
--   vultr / vultr-computer-storage:  USD per GB-month ($0.10/GB-month)
INSERT INTO "mk_provider_pricing" (
  "provider", "model", "input_per_million_usd", "cached_input_per_million_usd",
  "output_per_million_usd", "service_fee_rate", "is_active"
)
VALUES
  ('vultr', 'vultr-computer-runtime', 0.00200000, NULL, 0.00200000, 0.2000, true),
  ('vultr', 'vultr-computer-storage', 0.10000000, NULL, 0.10000000, 0.2000, true)
ON CONFLICT ("provider", "model") DO NOTHING;
