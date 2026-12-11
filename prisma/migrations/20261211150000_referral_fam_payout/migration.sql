-- FAM payout bookkeeping for referral rewards. Additive only.
ALTER TABLE "referral_rewards" ADD COLUMN IF NOT EXISTS "payout_last_valid" BIGINT;
ALTER TABLE "referral_rewards" ADD COLUMN IF NOT EXISTS "payout_attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "referral_rewards" ADD COLUMN IF NOT EXISTS "payout_error" VARCHAR(200);
CREATE INDEX IF NOT EXISTS "referral_rewards_status_idx" ON "referral_rewards" ("status", "created_at");
