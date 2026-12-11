-- Dropship listing approvals. Additive only.
ALTER TABLE "store_listings" ADD COLUMN IF NOT EXISTS "reviewed_by" UUID;
ALTER TABLE "store_listings" ADD COLUMN IF NOT EXISTS "reviewed_at" TIMESTAMPTZ(6);
ALTER TABLE "store_listings" ADD COLUMN IF NOT EXISTS "review_note" VARCHAR(280);
CREATE INDEX IF NOT EXISTS "store_listings_status_idx" ON "store_listings" ("status");
