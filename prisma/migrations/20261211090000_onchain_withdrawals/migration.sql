-- On-chain withdrawals (ALGO, FARM, USDC on Algorand). Additive only.
CREATE TABLE IF NOT EXISTS "onchain_withdrawals" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "reference" VARCHAR(64) NOT NULL,
    "user_id" UUID NOT NULL,
    "business_id" UUID,
    "business_wallet_id" UUID,
    "actor_user_id" UUID,
    "idempotency_key" VARCHAR(160) NOT NULL,
    "request_hash" VARCHAR(64) NOT NULL,
    "network" VARCHAR(20) NOT NULL,
    "asset" VARCHAR(10) NOT NULL,
    "asset_id" BIGINT NOT NULL,
    "decimals" INTEGER NOT NULL,
    "to_address" VARCHAR(64) NOT NULL,
    "amount_farm" DECIMAL(30,8) NOT NULL,
    "fee_farm" DECIMAL(30,8) NOT NULL,
    "settlement_farm" DECIMAL(30,8) NOT NULL,
    "rate_kes" DECIMAL(20,8) NOT NULL,
    "rate_source" VARCHAR(255),
    "asset_units" BIGINT NOT NULL,
    "source_role" VARCHAR(20) NOT NULL,
    "from_address" VARCHAR(64) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'queued',
    "tx_id" VARCHAR(64),
    "last_valid" BIGINT,
    "confirmed_round" BIGINT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submitted_at" TIMESTAMPTZ(6),
    "confirmed_at" TIMESTAMPTZ(6),
    "refunded_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "onchain_withdrawals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "onchain_withdrawals_reference_key" ON "onchain_withdrawals"("reference");
CREATE UNIQUE INDEX IF NOT EXISTS "onchain_withdrawals_tx_id_key" ON "onchain_withdrawals"("tx_id");
CREATE UNIQUE INDEX IF NOT EXISTS "onchain_withdrawals_user_id_idempotency_key_key" ON "onchain_withdrawals"("user_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "onchain_withdrawals_status_next_attempt_at_idx" ON "onchain_withdrawals"("status", "next_attempt_at");
CREATE INDEX IF NOT EXISTS "onchain_withdrawals_created_at_idx" ON "onchain_withdrawals"("created_at");
