-- Referral rewards ledger + admin config. Additive only.
CREATE TABLE IF NOT EXISTS "referral_rewards" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "referrer_user_id" UUID NOT NULL,
    "referred_user_id" UUID NOT NULL,
    "milestone" VARCHAR(20) NOT NULL,
    "amount" DECIMAL(30,6) NOT NULL,
    "asset" VARCHAR(10) NOT NULL,
    "payout_source" VARCHAR(64),
    "status" VARCHAR(20) NOT NULL DEFAULT 'accrued',
    "blocked_reason" VARCHAR(64),
    "payout_reference" VARCHAR(128),
    "paid_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    CONSTRAINT "referral_rewards_pkey" PRIMARY KEY ("id")
);
-- Each milestone is paid at most once per referred user.
CREATE UNIQUE INDEX IF NOT EXISTS "referral_rewards_referred_milestone_key" ON "referral_rewards" ("referred_user_id", "milestone");
CREATE INDEX IF NOT EXISTS "referral_rewards_referrer_idx" ON "referral_rewards" ("referrer_user_id", "created_at");

CREATE TABLE IF NOT EXISTS "referral_reward_config" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "personal_amount" DECIMAL(30,6) NOT NULL DEFAULT 20,
    "merchant_amount" DECIMAL(30,6) NOT NULL DEFAULT 50,
    "business_amount" DECIMAL(30,6) NOT NULL DEFAULT 130,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    CONSTRAINT "referral_reward_config_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "referral_reward_config_single_row" CHECK ("id" = 1)
);
