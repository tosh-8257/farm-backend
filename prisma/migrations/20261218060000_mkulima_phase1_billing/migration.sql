-- Mkulima AI Phase 1: Core Prepaid Wallet Billing & Provider Pricing

CREATE TABLE IF NOT EXISTS "mk_provider_pricing" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "provider" VARCHAR(50) NOT NULL,
  "model" VARCHAR(100) NOT NULL,
  "input_per_million_usd" DECIMAL(20, 8) NOT NULL,
  "cached_input_per_million_usd" DECIMAL(20, 8),
  "output_per_million_usd" DECIMAL(20, 8) NOT NULL,
  "service_fee_rate" DECIMAL(10, 4) NOT NULL DEFAULT 0.2000,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_provider_pricing_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_provider_pricing_provider_model_key"
  ON "mk_provider_pricing"("provider", "model");
CREATE INDEX IF NOT EXISTS "mk_provider_pricing_active_idx"
  ON "mk_provider_pricing"("is_active");

CREATE TABLE IF NOT EXISTS "mk_spending_limits" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "per_operation_limit_farm" DECIMAL(30, 8),
  "daily_limit_farm" DECIMAL(30, 8),
  "monthly_limit_farm" DECIMAL(30, 8),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_spending_limits_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_spending_limits_user_id_key"
  ON "mk_spending_limits"("user_id");

CREATE TABLE IF NOT EXISTS "mk_wallet_reservations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "wallet_id" UUID NOT NULL,
  "idempotency_key" VARCHAR(128) NOT NULL,
  "conversation_id" UUID,
  "task_id" VARCHAR(128),
  "provider" VARCHAR(50) NOT NULL DEFAULT 'xai',
  "model" VARCHAR(100) NOT NULL,
  "reserved_farm" DECIMAL(30, 8) NOT NULL,
  "settled_farm" DECIMAL(30, 8) NOT NULL DEFAULT 0,
  "released_farm" DECIMAL(30, 8) NOT NULL DEFAULT 0,
  "status" VARCHAR(24) NOT NULL DEFAULT 'reserved',
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "settled_at" TIMESTAMPTZ(6),
  "released_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_wallet_reservations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_wallet_reservations_idempotency_key_key"
  ON "mk_wallet_reservations"("idempotency_key");
CREATE INDEX IF NOT EXISTS "mk_wallet_reservations_user_status_idx"
  ON "mk_wallet_reservations"("user_id", "status");
CREATE INDEX IF NOT EXISTS "mk_wallet_reservations_status_exp_idx"
  ON "mk_wallet_reservations"("status", "expires_at");

CREATE TABLE IF NOT EXISTS "mk_billing_records" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "receipt_number" VARCHAR(64) NOT NULL,
  "user_id" UUID NOT NULL,
  "conversation_id" UUID,
  "task_id" VARCHAR(128),
  "reservation_id" UUID NOT NULL,
  "wallet_transaction_id" UUID,
  "transaction_ref" VARCHAR(255),
  "provider" VARCHAR(50) NOT NULL DEFAULT 'xai',
  "model" VARCHAR(100) NOT NULL,
  "prompt_tokens" INTEGER NOT NULL DEFAULT 0,
  "cached_tokens" INTEGER NOT NULL DEFAULT 0,
  "completion_tokens" INTEGER NOT NULL DEFAULT 0,
  "total_tokens" INTEGER NOT NULL DEFAULT 0,
  "cost_source" VARCHAR(24) NOT NULL,
  "provider_cost_usd" DECIMAL(20, 10) NOT NULL,
  "usd_kes_rate" DECIMAL(20, 8) NOT NULL,
  "provider_cost_farm" DECIMAL(30, 8) NOT NULL,
  "service_fee_rate" DECIMAL(10, 4) NOT NULL DEFAULT 0.2000,
  "service_fee_farm" DECIMAL(30, 8) NOT NULL,
  "final_charge_farm" DECIMAL(30, 8) NOT NULL,
  "customer_description" VARCHAR(255) NOT NULL DEFAULT 'Mkulima Usage Fees',
  "settlement_status" VARCHAR(24) NOT NULL DEFAULT 'settled',
  "refund_status" VARCHAR(24) NOT NULL DEFAULT 'none',
  "refunded_farm" DECIMAL(30, 8) NOT NULL DEFAULT 0,
  "refund_transaction_id" UUID,
  "refund_reason" VARCHAR(500),
  "reconciliation_details" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_billing_records_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_billing_records_receipt_number_key"
  ON "mk_billing_records"("receipt_number");
CREATE UNIQUE INDEX IF NOT EXISTS "mk_billing_records_reservation_id_key"
  ON "mk_billing_records"("reservation_id");
CREATE INDEX IF NOT EXISTS "mk_billing_records_user_created_idx"
  ON "mk_billing_records"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_billing_records_status_idx"
  ON "mk_billing_records"("settlement_status");
CREATE INDEX IF NOT EXISTS "mk_billing_records_tx_idx"
  ON "mk_billing_records"("wallet_transaction_id");

-- Seed default xAI Grok pricing (20% Mkulima service fee)
INSERT INTO "mk_provider_pricing" ("provider", "model", "input_per_million_usd", "cached_input_per_million_usd", "output_per_million_usd", "service_fee_rate", "is_active")
VALUES
  ('xai', 'grok-4.3', 2.00000000, 0.50000000, 10.00000000, 0.2000, true),
  ('xai', 'grok-4', 3.00000000, 0.75000000, 15.00000000, 0.2000, true),
  ('xai', 'grok-3', 3.00000000, 0.75000000, 15.00000000, 0.2000, true),
  ('xai', 'grok-3-mini', 0.30000000, 0.07500000, 0.50000000, 0.2000, true)
ON CONFLICT ("provider", "model") DO NOTHING;
