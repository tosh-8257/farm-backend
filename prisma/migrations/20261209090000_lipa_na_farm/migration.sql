-- Lipa na FARM: FARM balance -> M-Pesa till / paybill / mobile via Paystack.
CREATE TABLE IF NOT EXISTS "lipa_payments" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "wallet_id" UUID NOT NULL,
  "reference" VARCHAR(50) NOT NULL,
  "idempotency_key" VARCHAR(120) NOT NULL,
  "request_hash" VARCHAR(64) NOT NULL,
  "kind" VARCHAR(10) NOT NULL,
  "destination" VARCHAR(20) NOT NULL,
  "account_reference" VARCHAR(50),
  "recipient_name" VARCHAR(120),
  "name_verified" BOOLEAN NOT NULL DEFAULT false,
  "recipient_code" VARCHAR(64),
  "transfer_code" VARCHAR(64),
  "amount" DECIMAL(30,8) NOT NULL,
  "fee" DECIMAL(30,8) NOT NULL,
  "total" DECIMAL(30,8) NOT NULL,
  "fee_bps" INTEGER NOT NULL,
  "currency" VARCHAR(5) NOT NULL DEFAULT 'KES',
  "status" VARCHAR(20) NOT NULL DEFAULT 'held',
  "transaction_id" UUID,
  "failure_reason" TEXT,
  "completed_at" TIMESTAMPTZ(6),
  "refunded_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "lipa_payments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "lipa_payments_amounts_positive" CHECK ("amount" > 0 AND "fee" >= 0 AND "total" = "amount" + "fee")
);
CREATE UNIQUE INDEX IF NOT EXISTS "lipa_payments_reference_key" ON "lipa_payments" ("reference");
CREATE UNIQUE INDEX IF NOT EXISTS "lipa_payments_user_id_idempotency_key_key" ON "lipa_payments" ("user_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "lipa_payments_user_id_created_at_idx" ON "lipa_payments" ("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "lipa_payments_status_created_at_idx" ON "lipa_payments" ("status", "created_at");

CREATE TABLE IF NOT EXISTS "lipa_recipients" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "kind" VARCHAR(10) NOT NULL,
  "destination" VARCHAR(20) NOT NULL,
  "account_reference" VARCHAR(50) NOT NULL DEFAULT '',
  "name" VARCHAR(120),
  "nickname" VARCHAR(60),
  "recipient_code" VARCHAR(64),
  "saved" BOOLEAN NOT NULL DEFAULT false,
  "use_count" INTEGER NOT NULL DEFAULT 0,
  "last_used_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "lipa_recipients_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "lipa_recipients_user_id_kind_destination_account_reference_key" ON "lipa_recipients" ("user_id", "kind", "destination", "account_reference");
CREATE INDEX IF NOT EXISTS "lipa_recipients_user_id_last_used_at_idx" ON "lipa_recipients" ("user_id", "last_used_at" DESC);
