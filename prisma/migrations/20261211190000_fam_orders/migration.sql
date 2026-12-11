-- FAM buy / sell / send orders. Additive only.
CREATE TABLE IF NOT EXISTS "fam_orders" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "kind" VARCHAR(10) NOT NULL,
  "amount" DECIMAL(30,6) NOT NULL,
  "to_address" VARCHAR(64),
  "to_user_id" UUID,
  "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "tx_id" VARCHAR(64),
  "last_valid" BIGINT,
  "transaction_id" UUID,
  "idempotency_key" VARCHAR(64),
  "error" VARCHAR(200),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "fam_orders_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "fam_orders_tx_id_key" ON "fam_orders" ("tx_id");
CREATE UNIQUE INDEX IF NOT EXISTS "fam_orders_user_idem_key" ON "fam_orders" ("user_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "fam_orders_user_created_idx" ON "fam_orders" ("user_id", "created_at");
CREATE INDEX IF NOT EXISTS "fam_orders_status_idx" ON "fam_orders" ("status", "created_at");
