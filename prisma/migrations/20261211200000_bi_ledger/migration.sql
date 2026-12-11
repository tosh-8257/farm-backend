-- Business Intelligence double-entry books. Additive only.
CREATE TABLE IF NOT EXISTS "bi_accounts" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "scope_key" VARCHAR(80) NOT NULL,
  "code" VARCHAR(10) NOT NULL,
  "name" VARCHAR(80) NOT NULL,
  "type" VARCHAR(12) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "bi_accounts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "bi_accounts_scope_code_key" ON "bi_accounts" ("scope_key", "code");

CREATE TABLE IF NOT EXISTS "bi_journal" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "scope_key" VARCHAR(80) NOT NULL,
  "entry_date" DATE NOT NULL,
  "kind" VARCHAR(24) NOT NULL,
  "memo" VARCHAR(200),
  "counterparty" VARCHAR(120),
  "idempotency_key" VARCHAR(80) NOT NULL,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "bi_journal_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "bi_journal_scope_idem_key" ON "bi_journal" ("scope_key", "idempotency_key");
CREATE INDEX IF NOT EXISTS "bi_journal_scope_date_idx" ON "bi_journal" ("scope_key", "entry_date");

CREATE TABLE IF NOT EXISTS "bi_journal_lines" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "journal_id" UUID NOT NULL REFERENCES "bi_journal"("id") ON DELETE CASCADE,
  "account_code" VARCHAR(10) NOT NULL,
  "debit" DECIMAL(30,2) NOT NULL DEFAULT 0,
  "credit" DECIMAL(30,2) NOT NULL DEFAULT 0,
  CONSTRAINT "bi_journal_lines_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "bi_journal_lines_journal_idx" ON "bi_journal_lines" ("journal_id");
