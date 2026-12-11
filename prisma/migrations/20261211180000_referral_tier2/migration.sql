-- Secondary (tier-2) referral rewards. Additive only.
ALTER TABLE "referral_rewards" ADD COLUMN IF NOT EXISTS "tier" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "referral_rewards" ADD COLUMN IF NOT EXISTS "source_reward_id" UUID;
CREATE UNIQUE INDEX IF NOT EXISTS "referral_rewards_source_reward_key" ON "referral_rewards" ("source_reward_id");
