-- Mkulima AI Phase 6: Automations, Admin Dashboard & Monitoring

CREATE TABLE IF NOT EXISTS "mk_automations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "agent_id" UUID,
  "name" VARCHAR(140) NOT NULL,
  "description" VARCHAR(500),
  "trigger_type" VARCHAR(24) NOT NULL DEFAULT 'schedule',
  "cron_expression" VARCHAR(100),
  "timezone" VARCHAR(64) NOT NULL DEFAULT 'Africa/Nairobi',
  "event_type" VARCHAR(80),
  "prompt" TEXT NOT NULL,
  "status" VARCHAR(32) NOT NULL DEFAULT 'active',
  "max_cost_per_run_farm" DECIMAL(30, 8),
  "last_run_at" TIMESTAMPTZ(6),
  "next_run_at" TIMESTAMPTZ(6),
  "failure_count" INTEGER NOT NULL DEFAULT 0,
  "pause_reason" VARCHAR(255),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_automations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_automations_user_created_idx"
  ON "mk_automations"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_automations_status_next_idx"
  ON "mk_automations"("status", "next_run_at");
CREATE INDEX IF NOT EXISTS "mk_automations_trigger_event_idx"
  ON "mk_automations"("trigger_type", "event_type", "status");

CREATE TABLE IF NOT EXISTS "mk_automation_runs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "automation_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "idempotency_key" VARCHAR(128),
  "status" VARCHAR(32) NOT NULL DEFAULT 'queued',
  "trigger_source" VARCHAR(32) NOT NULL DEFAULT 'manual',
  "trigger_payload_json" JSONB,
  "output_summary" TEXT,
  "error_message" VARCHAR(500),
  "reservation_id" UUID,
  "customer_charge_farm" DECIMAL(30, 8) NOT NULL DEFAULT 0,
  "billing_record_id" UUID,
  "started_at" TIMESTAMPTZ(6),
  "completed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_automation_runs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_automation_runs_idempotency_key_key"
  ON "mk_automation_runs"("idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "mk_automation_runs_auto_created_idx"
  ON "mk_automation_runs"("automation_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_automation_runs_user_created_idx"
  ON "mk_automation_runs"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_automation_runs_status_created_idx"
  ON "mk_automation_runs"("status", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "mk_system_alerts" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "severity" VARCHAR(20) NOT NULL DEFAULT 'warning',
  "category" VARCHAR(32) NOT NULL DEFAULT 'automation',
  "title" VARCHAR(180) NOT NULL,
  "message" TEXT NOT NULL,
  "metadata_json" JSONB,
  "acknowledged_by" UUID,
  "acknowledged_at" TIMESTAMPTZ(6),
  "resolved_by" UUID,
  "resolved_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_system_alerts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_system_alerts_resolved_created_idx"
  ON "mk_system_alerts"("resolved_at", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_system_alerts_severity_created_idx"
  ON "mk_system_alerts"("severity", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_system_alerts_category_created_idx"
  ON "mk_system_alerts"("category", "created_at" DESC);
