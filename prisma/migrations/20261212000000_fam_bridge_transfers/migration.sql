-- FAM multichain transfer tracking (auto-relayer). Additive only.
CREATE TABLE IF NOT EXISTS "fam_bridge_transfers" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "direction" VARCHAR(12) NOT NULL,
  "source_chain" VARCHAR(12) NOT NULL,
  "dest_chain" VARCHAR(12) NOT NULL,
  "amount_base_units" BIGINT NOT NULL,
  "sender" VARCHAR(64) NOT NULL,
  "recipient" VARCHAR(64) NOT NULL,
  "source_tx_id" VARCHAR(80),
  "wormhole_sequence" BIGINT,
  "vaa_hex" TEXT,
  "receive_tx_id" VARCHAR(80),
  "dest_tx_id" VARCHAR(80),
  "status" VARCHAR(16) NOT NULL DEFAULT 'pending',
  "error" VARCHAR(300),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "idempotency_key" VARCHAR(64),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "fam_bridge_transfers_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "fam_bridge_transfers_source_tx_key" ON "fam_bridge_transfers" ("source_tx_id");
CREATE UNIQUE INDEX IF NOT EXISTS "fam_bridge_transfers_user_idem_key" ON "fam_bridge_transfers" ("user_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "fam_bridge_transfers_user_created_idx" ON "fam_bridge_transfers" ("user_id", "created_at");
CREATE INDEX IF NOT EXISTS "fam_bridge_transfers_status_idx" ON "fam_bridge_transfers" ("status", "updated_at");
