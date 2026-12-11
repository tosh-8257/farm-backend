-- FΛЯM Community hub. Additive only. Rewards are off-wallet records: nothing
-- here touches spendable balances, mints FAM or sends tokens.
CREATE TABLE IF NOT EXISTS "community_members" (
  "user_id" UUID NOT NULL,
  "display_name" VARCHAR(60),
  "bio" VARCHAR(280),
  "joined_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "hidden" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "community_members_pkey" PRIMARY KEY ("user_id")
);

CREATE TABLE IF NOT EXISTS "community_activities" (
  "code" VARCHAR(40) NOT NULL,
  "name" VARCHAR(80) NOT NULL,
  "description" VARCHAR(280),
  "reward_fam" DECIMAL(20,6) NOT NULL DEFAULT 0,
  "daily_cap" INTEGER NOT NULL DEFAULT 1,
  "claimable" BOOLEAN NOT NULL DEFAULT false,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "updated_by" UUID,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "community_activities_pkey" PRIMARY KEY ("code")
);

CREATE TABLE IF NOT EXISTS "community_campaigns" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "title" VARCHAR(120) NOT NULL,
  "description" VARCHAR(1000),
  "starts_at" TIMESTAMPTZ(6) NOT NULL,
  "ends_at" TIMESTAMPTZ(6) NOT NULL,
  "status" VARCHAR(12) NOT NULL DEFAULT 'draft',
  "reward_pool_fam" DECIMAL(20,6) NOT NULL DEFAULT 0,
  "activity_codes" JSONB NOT NULL DEFAULT '[]',
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "community_campaigns_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "community_campaigns_status_idx" ON "community_campaigns" ("status", "ends_at");

CREATE TABLE IF NOT EXISTS "community_rewards" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "activity_code" VARCHAR(40) NOT NULL,
  "campaign_id" UUID,
  "amount_fam" DECIMAL(20,6) NOT NULL,
  "status" VARCHAR(12) NOT NULL DEFAULT 'pending',
  "idempotency_key" VARCHAR(120) NOT NULL,
  "note" VARCHAR(280),
  "reviewed_by" UUID,
  "reviewed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "community_rewards_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "community_rewards_idem_key" ON "community_rewards" ("idempotency_key");
CREATE INDEX IF NOT EXISTS "community_rewards_user_idx" ON "community_rewards" ("user_id", "created_at");
CREATE INDEX IF NOT EXISTS "community_rewards_status_idx" ON "community_rewards" ("status");
