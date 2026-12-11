-- Fee engine v2: versioned fee schedules with effective dates, promo windows,
-- scoped rules and an audit trail. Additive only. No version is created here,
-- so live rates stay exactly as they are until a super admin approves one.
CREATE TABLE IF NOT EXISTS "fee_config_versions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "label" VARCHAR(120) NOT NULL,
  "kind" VARCHAR(12) NOT NULL DEFAULT 'standard',
  "status" VARCHAR(12) NOT NULL DEFAULT 'draft',
  "effective_from" TIMESTAMPTZ(6) NOT NULL,
  "effective_to" TIMESTAMPTZ(6),
  "rules" JSONB NOT NULL DEFAULT '[]',
  "note" VARCHAR(500),
  "created_by" UUID NOT NULL,
  "approved_by" UUID,
  "approved_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "fee_config_versions_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "fee_config_versions_status_from_idx" ON "fee_config_versions" ("status", "effective_from");

CREATE TABLE IF NOT EXISTS "fee_config_audit" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "version_id" UUID NOT NULL,
  "action" VARCHAR(20) NOT NULL,
  "actor_id" UUID NOT NULL,
  "before" JSONB,
  "after" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "fee_config_audit_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "fee_config_audit_version_idx" ON "fee_config_audit" ("version_id", "created_at");

ALTER TABLE "transactions" ADD COLUMN IF NOT EXISTS "fee_version_id" UUID;
CREATE INDEX IF NOT EXISTS "idx_transactions_fee_version" ON "transactions" ("fee_version_id");

-- Stamp the fee version in force on every new transaction (promo first),
-- whichever code path creates it. Null while no version is approved.
CREATE OR REPLACE FUNCTION farm_stamp_fee_version() RETURNS trigger AS $$
BEGIN
  IF NEW.fee_version_id IS NULL THEN
    SELECT v.id INTO NEW.fee_version_id
      FROM fee_config_versions v
     WHERE v.status = 'approved'
       AND v.effective_from <= now()
       AND (v.effective_to IS NULL OR v.effective_to > now())
     ORDER BY (v.kind = 'promo') DESC, v.effective_from DESC
     LIMIT 1;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_transactions_fee_version ON "transactions";
CREATE TRIGGER trg_transactions_fee_version
  BEFORE INSERT ON "transactions"
  FOR EACH ROW EXECUTE FUNCTION farm_stamp_fee_version();
