-- FARM Community Group Chat, Business Campaign Marketplace & FAM-to-FARM-Coin Conversion

CREATE TABLE IF NOT EXISTS "community_groups" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "slug" VARCHAR(64) NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "description" VARCHAR(500),
  "group_type" VARCHAR(32) NOT NULL DEFAULT 'public_chat',
  "pinned_notice" VARCHAR(2000),
  "rules_text" VARCHAR(4000),
  "edit_window_sec" INTEGER NOT NULL DEFAULT 900,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "community_groups_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "community_groups_slug_key" ON "community_groups"("slug");

CREATE TABLE IF NOT EXISTS "community_group_members" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "group_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "role" VARCHAR(24) NOT NULL DEFAULT 'member',
  "muted_until" TIMESTAMPTZ(6),
  "suspended_until" TIMESTAMPTZ(6),
  "banned_at" TIMESTAMPTZ(6),
  "ban_reason" VARCHAR(500),
  "last_read_at" TIMESTAMPTZ(6),
  "joined_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "community_group_members_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "community_group_members_group_fk" FOREIGN KEY ("group_id") REFERENCES "community_groups"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "community_group_members_group_user_key" ON "community_group_members"("group_id", "user_id");
CREATE INDEX IF NOT EXISTS "community_group_members_user_idx" ON "community_group_members"("user_id");

CREATE TABLE IF NOT EXISTS "community_messages" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "group_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "reply_to_id" UUID,
  "body" VARCHAR(4000) NOT NULL,
  "idempotency_key" VARCHAR(128),
  "edited_at" TIMESTAMPTZ(6),
  "retracted_at" TIMESTAMPTZ(6),
  "hidden_at" TIMESTAMPTZ(6),
  "hidden_by" UUID,
  "hidden_reason" VARCHAR(500),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "community_messages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "community_messages_group_fk" FOREIGN KEY ("group_id") REFERENCES "community_groups"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "community_messages_idempotency_key_key" ON "community_messages"("idempotency_key");
CREATE INDEX IF NOT EXISTS "community_messages_group_created_idx" ON "community_messages"("group_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "community_messages_user_created_idx" ON "community_messages"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "community_messages_reply_idx" ON "community_messages"("reply_to_id");

CREATE TABLE IF NOT EXISTS "community_message_attachments" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "message_id" UUID NOT NULL,
  "url" VARCHAR(1000) NOT NULL,
  "mime_type" VARCHAR(100) NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "filename" VARCHAR(255),
  "scan_status" VARCHAR(24) NOT NULL DEFAULT 'clean',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "community_message_attachments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "community_msg_attachments_msg_fk" FOREIGN KEY ("message_id") REFERENCES "community_messages"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "community_msg_attachments_msg_idx" ON "community_message_attachments"("message_id");

CREATE TABLE IF NOT EXISTS "community_message_reactions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "message_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "emoji" VARCHAR(32) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "community_message_reactions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "community_msg_reactions_msg_fk" FOREIGN KEY ("message_id") REFERENCES "community_messages"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "community_msg_reactions_unique" ON "community_message_reactions"("message_id", "user_id", "emoji");
CREATE INDEX IF NOT EXISTS "community_msg_reactions_msg_idx" ON "community_message_reactions"("message_id");

CREATE TABLE IF NOT EXISTS "community_reports" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "reporter_user_id" UUID NOT NULL,
  "target_user_id" UUID,
  "message_id" UUID,
  "category" VARCHAR(40) NOT NULL,
  "reason" VARCHAR(1000) NOT NULL,
  "status" VARCHAR(24) NOT NULL DEFAULT 'open',
  "reviewed_by" UUID,
  "review_note" VARCHAR(1000),
  "reviewed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "community_reports_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "community_reports_status_idx" ON "community_reports"("status", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "community_reports_msg_idx" ON "community_reports"("message_id");

CREATE TABLE IF NOT EXISTS "community_moderation_actions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "actor_user_id" UUID NOT NULL,
  "target_user_id" UUID NOT NULL,
  "message_id" UUID,
  "report_id" UUID,
  "action" VARCHAR(32) NOT NULL,
  "reason" VARCHAR(1000) NOT NULL,
  "expires_at" TIMESTAMPTZ(6),
  "appeal_status" VARCHAR(24) NOT NULL DEFAULT 'none',
  "appeal_reason" VARCHAR(1000),
  "appeal_submitted_at" TIMESTAMPTZ(6),
  "appeal_reviewed_by" UUID,
  "appeal_reviewed_at" TIMESTAMPTZ(6),
  "appeal_decision_note" VARCHAR(1000),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "community_moderation_actions_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "community_mod_actions_target_idx" ON "community_moderation_actions"("target_user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "community_mod_actions_appeal_idx" ON "community_moderation_actions"("appeal_status", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "community_announcements" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "group_id" UUID NOT NULL,
  "author_user_id" UUID NOT NULL,
  "title" VARCHAR(200) NOT NULL,
  "body" VARCHAR(8000) NOT NULL,
  "pinned" BOOLEAN NOT NULL DEFAULT false,
  "important" BOOLEAN NOT NULL DEFAULT false,
  "retracted_at" TIMESTAMPTZ(6),
  "edited_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "community_announcements_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "community_announcements_group_fk" FOREIGN KEY ("group_id") REFERENCES "community_groups"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "community_announcements_group_idx" ON "community_announcements"("group_id", "pinned", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "community_user_preferences" (
  "user_id" UUID NOT NULL,
  "mute_group_chat" BOOLEAN NOT NULL DEFAULT false,
  "mute_announcements" BOOLEAN NOT NULL DEFAULT false,
  "notify_replies_mentions" BOOLEAN NOT NULL DEFAULT true,
  "notify_campaign_launches" BOOLEAN NOT NULL DEFAULT true,
  "notify_campaign_deadlines" BOOLEAN NOT NULL DEFAULT true,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "community_user_preferences_pkey" PRIMARY KEY ("user_id")
);

CREATE TABLE IF NOT EXISTS "campaign_categories" (
  "code" VARCHAR(64) NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "description" VARCHAR(500),
  "active" BOOLEAN NOT NULL DEFAULT true,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "campaign_categories_pkey" PRIMARY KEY ("code")
);

CREATE TABLE IF NOT EXISTS "business_campaigns" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "business_id" UUID NOT NULL,
  "created_by_user_id" UUID NOT NULL,
  "category_code" VARCHAR(64) NOT NULL,
  "title" VARCHAR(160) NOT NULL,
  "summary" VARCHAR(400) NOT NULL,
  "description" VARCHAR(5000) NOT NULL,
  "objective" VARCHAR(1000) NOT NULL,
  "instructions_json" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "eligibility_text" VARCHAR(1500),
  "evidence_required" VARCHAR(1500) NOT NULL,
  "banner_url" VARCHAR(1000),
  "support_contact" VARCHAR(255),
  "terms_text" VARCHAR(4000) NOT NULL,
  "privacy_notice" VARCHAR(2000),
  "reward_per_participant_fam" DECIMAL(20,6) NOT NULL,
  "max_participants" INTEGER NOT NULL,
  "total_budget_fam" DECIMAL(20,6) NOT NULL,
  "platform_fee_fam" DECIMAL(20,6) NOT NULL DEFAULT 0,
  "reserved_fam" DECIMAL(20,6) NOT NULL DEFAULT 0,
  "paid_fam" DECIMAL(20,6) NOT NULL DEFAULT 0,
  "released_fam" DECIMAL(20,6) NOT NULL DEFAULT 0,
  "approved_participants_count" INTEGER NOT NULL DEFAULT 0,
  "allow_repeat_participation" BOOLEAN NOT NULL DEFAULT false,
  "is_sponsored" BOOLEAN NOT NULL DEFAULT false,
  "starts_at" TIMESTAMPTZ(6) NOT NULL,
  "ends_at" TIMESTAMPTZ(6) NOT NULL,
  "submission_deadline" TIMESTAMPTZ(6),
  "status" VARCHAR(32) NOT NULL DEFAULT 'draft',
  "reviewed_by_user_id" UUID,
  "reviewed_at" TIMESTAMPTZ(6),
  "review_note" VARCHAR(1000),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "business_campaigns_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "business_campaigns_category_fk" FOREIGN KEY ("category_code") REFERENCES "campaign_categories"("code")
);
CREATE INDEX IF NOT EXISTS "business_campaigns_biz_status_idx" ON "business_campaigns"("business_id", "status");
CREATE INDEX IF NOT EXISTS "business_campaigns_status_dates_idx" ON "business_campaigns"("status", "starts_at", "ends_at");
CREATE INDEX IF NOT EXISTS "business_campaigns_cat_status_idx" ON "business_campaigns"("category_code", "status");

CREATE TABLE IF NOT EXISTS "campaign_participants" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "campaign_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "status" VARCHAR(32) NOT NULL DEFAULT 'in_progress',
  "flagged_suspicious" BOOLEAN NOT NULL DEFAULT false,
  "flag_reason" VARCHAR(500),
  "joined_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "campaign_participants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "campaign_participants_camp_fk" FOREIGN KEY ("campaign_id") REFERENCES "business_campaigns"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_participants_camp_user_key" ON "campaign_participants"("campaign_id", "user_id");
CREATE INDEX IF NOT EXISTS "campaign_participants_user_idx" ON "campaign_participants"("user_id", "joined_at" DESC);

CREATE TABLE IF NOT EXISTS "campaign_submissions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "campaign_id" UUID NOT NULL,
  "participant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "status" VARCHAR(32) NOT NULL DEFAULT 'submitted',
  "notes" VARCHAR(3000),
  "proof_summary" VARCHAR(1500),
  "idempotency_key" VARCHAR(128),
  "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewed_by_user_id" UUID,
  "reviewed_at" TIMESTAMPTZ(6),
  "review_note" VARCHAR(1000),
  "reward_ledger_id" UUID,
  "flagged_suspicious" BOOLEAN NOT NULL DEFAULT false,
  "flag_reason" VARCHAR(500),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "campaign_submissions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "campaign_submissions_camp_fk" FOREIGN KEY ("campaign_id") REFERENCES "business_campaigns"("id") ON DELETE CASCADE,
  CONSTRAINT "campaign_submissions_part_fk" FOREIGN KEY ("participant_id") REFERENCES "campaign_participants"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_submissions_idempotency_key_key" ON "campaign_submissions"("idempotency_key");
CREATE INDEX IF NOT EXISTS "campaign_submissions_camp_status_idx" ON "campaign_submissions"("campaign_id", "status");
CREATE INDEX IF NOT EXISTS "campaign_submissions_user_idx" ON "campaign_submissions"("user_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "campaign_submission_evidence" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "submission_id" UUID NOT NULL,
  "evidence_type" VARCHAR(24) NOT NULL,
  "url" VARCHAR(1000),
  "mime_type" VARCHAR(100),
  "size_bytes" INTEGER,
  "caption" VARCHAR(500),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "campaign_submission_evidence_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "campaign_sub_evidence_sub_fk" FOREIGN KEY ("submission_id") REFERENCES "campaign_submissions"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "campaign_sub_evidence_sub_idx" ON "campaign_submission_evidence"("submission_id");

CREATE TABLE IF NOT EXISTS "campaign_reviews" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "submission_id" UUID NOT NULL,
  "reviewer_user_id" UUID NOT NULL,
  "decision" VARCHAR(32) NOT NULL,
  "reason" VARCHAR(1000),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "campaign_reviews_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "campaign_reviews_sub_fk" FOREIGN KEY ("submission_id") REFERENCES "campaign_submissions"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "campaign_reviews_sub_idx" ON "campaign_reviews"("submission_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "campaign_budget_reservations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "campaign_id" UUID NOT NULL,
  "business_id" UUID NOT NULL,
  "amount_fam" DECIMAL(20,6) NOT NULL,
  "released_fam" DECIMAL(20,6) NOT NULL DEFAULT 0,
  "status" VARCHAR(24) NOT NULL DEFAULT 'active',
  "idempotency_key" VARCHAR(128) NOT NULL,
  "funding_source" VARCHAR(64) NOT NULL DEFAULT 'business_fam_allocation',
  "created_by_user_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "campaign_budget_reservations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "campaign_budget_res_camp_fk" FOREIGN KEY ("campaign_id") REFERENCES "business_campaigns"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_budget_reservations_idempotency_key_key" ON "campaign_budget_reservations"("idempotency_key");
CREATE INDEX IF NOT EXISTS "campaign_budget_res_camp_idx" ON "campaign_budget_reservations"("campaign_id", "status");
CREATE INDEX IF NOT EXISTS "campaign_budget_res_biz_idx" ON "campaign_budget_reservations"("business_id");

CREATE TABLE IF NOT EXISTS "campaign_reward_ledger" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "campaign_id" UUID NOT NULL,
  "business_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "submission_id" UUID NOT NULL,
  "amount_fam" DECIMAL(20,6) NOT NULL,
  "approver_user_id" UUID NOT NULL,
  "credit_reference" VARCHAR(128) NOT NULL,
  "idempotency_key" VARCHAR(128) NOT NULL,
  "community_reward_id" UUID,
  "status" VARCHAR(24) NOT NULL DEFAULT 'credited',
  "note" VARCHAR(500),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "campaign_reward_ledger_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "campaign_reward_ledger_camp_fk" FOREIGN KEY ("campaign_id") REFERENCES "business_campaigns"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_reward_ledger_submission_id_key" ON "campaign_reward_ledger"("submission_id");
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_reward_ledger_credit_reference_key" ON "campaign_reward_ledger"("credit_reference");
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_reward_ledger_idempotency_key_key" ON "campaign_reward_ledger"("idempotency_key");
CREATE INDEX IF NOT EXISTS "campaign_reward_ledger_user_idx" ON "campaign_reward_ledger"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "campaign_reward_ledger_camp_idx" ON "campaign_reward_ledger"("campaign_id");

CREATE TABLE IF NOT EXISTS "campaign_disputes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "campaign_id" UUID NOT NULL,
  "submission_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "reason" VARCHAR(1500) NOT NULL,
  "status" VARCHAR(32) NOT NULL DEFAULT 'open',
  "resolved_by_user_id" UUID,
  "resolution_note" VARCHAR(1000),
  "resolved_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "campaign_disputes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "campaign_disputes_sub_fk" FOREIGN KEY ("submission_id") REFERENCES "campaign_submissions"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "campaign_disputes_status_idx" ON "campaign_disputes"("status", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "campaign_disputes_sub_idx" ON "campaign_disputes"("submission_id");

CREATE TABLE IF NOT EXISTS "campaign_audit_logs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "actor_user_id" UUID NOT NULL,
  "campaign_id" UUID,
  "entity_type" VARCHAR(64) NOT NULL,
  "entity_id" VARCHAR(128),
  "action" VARCHAR(80) NOT NULL,
  "before_json" JSONB,
  "after_json" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "campaign_audit_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "campaign_audit_logs_camp_idx" ON "campaign_audit_logs"("campaign_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "campaign_audit_logs_actor_idx" ON "campaign_audit_logs"("actor_user_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "community_fam_allocations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "code" VARCHAR(32) NOT NULL DEFAULT 'default',
  "total_fam" DECIMAL(20,6) NOT NULL,
  "reserved_fam" DECIMAL(20,6) NOT NULL DEFAULT 0,
  "distributed_fam" DECIMAL(20,6) NOT NULL DEFAULT 0,
  "updated_by" UUID,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "community_fam_allocations_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "community_fam_allocations_code_key" ON "community_fam_allocations"("code");

CREATE TABLE IF NOT EXISTS "fam_conversion_config" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "code" VARCHAR(32) NOT NULL DEFAULT 'default',
  "conversion_enabled" BOOLEAN NOT NULL DEFAULT false,
  "min_fam" DECIMAL(20,6) NOT NULL DEFAULT 10,
  "max_fam" DECIMAL(20,6) NOT NULL DEFAULT 50000,
  "daily_user_cap_fam" DECIMAL(20,6) NOT NULL DEFAULT 100000,
  "fee_bps" INTEGER NOT NULL DEFAULT 0,
  "quote_ttl_seconds" INTEGER NOT NULL DEFAULT 300,
  "settlement_mode" VARCHAR(32) NOT NULL DEFAULT 'ledger_internal',
  "paused_reason" VARCHAR(500),
  "updated_by" UUID,
  "second_approver_id" UUID,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "fam_conversion_config_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "fam_conversion_config_code_key" ON "fam_conversion_config"("code");

CREATE TABLE IF NOT EXISTS "fam_conversion_rate_versions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "version_number" INTEGER NOT NULL,
  "fam_to_farm_rate" DECIMAL(20,8) NOT NULL,
  "fee_bps" INTEGER NOT NULL DEFAULT 0,
  "effective_from" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "effective_until" TIMESTAMPTZ(6),
  "is_active" BOOLEAN NOT NULL DEFAULT false,
  "created_by" UUID NOT NULL,
  "approved_by" UUID,
  "note" VARCHAR(500),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "fam_conversion_rate_versions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "fam_conversion_rate_versions_version_number_key" ON "fam_conversion_rate_versions"("version_number");
CREATE INDEX IF NOT EXISTS "fam_conv_rate_active_idx" ON "fam_conversion_rate_versions"("is_active", "effective_from" DESC);

CREATE TABLE IF NOT EXISTS "fam_conversion_liquidity_records" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "entry_type" VARCHAR(32) NOT NULL,
  "amount_farm" DECIMAL(30,8) NOT NULL,
  "balance_after_farm" DECIMAL(30,8) NOT NULL,
  "reference" VARCHAR(128) NOT NULL,
  "note" VARCHAR(500),
  "actor_user_id" UUID,
  "second_approver_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "fam_conversion_liquidity_records_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "fam_conversion_liquidity_records_reference_key" ON "fam_conversion_liquidity_records"("reference");
CREATE INDEX IF NOT EXISTS "fam_conv_liquidity_created_idx" ON "fam_conversion_liquidity_records"("created_at" DESC);

CREATE TABLE IF NOT EXISTS "fam_conversion_quotes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "rate_version_id" UUID NOT NULL,
  "fam_amount" DECIMAL(20,6) NOT NULL,
  "rate_fam_to_farm" DECIMAL(20,8) NOT NULL,
  "gross_farm_amount" DECIMAL(30,8) NOT NULL,
  "fee_bps" INTEGER NOT NULL DEFAULT 0,
  "fee_farm_amount" DECIMAL(30,8) NOT NULL,
  "net_farm_amount" DECIMAL(30,8) NOT NULL,
  "status" VARCHAR(24) NOT NULL DEFAULT 'active',
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "fam_conversion_quotes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "fam_conv_quotes_rate_fk" FOREIGN KEY ("rate_version_id") REFERENCES "fam_conversion_rate_versions"("id")
);
CREATE INDEX IF NOT EXISTS "fam_conv_quotes_user_idx" ON "fam_conversion_quotes"("user_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "fam_conversion_transactions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "quote_id" UUID NOT NULL,
  "idempotency_key" VARCHAR(128) NOT NULL,
  "fam_amount" DECIMAL(20,6) NOT NULL,
  "rate_fam_to_farm" DECIMAL(20,8) NOT NULL,
  "fee_farm_amount" DECIMAL(30,8) NOT NULL,
  "net_farm_amount" DECIMAL(30,8) NOT NULL,
  "fam_debit_reference" VARCHAR(128) NOT NULL,
  "farm_credit_reference" VARCHAR(128) NOT NULL,
  "wallet_transaction_id" UUID,
  "status" VARCHAR(24) NOT NULL DEFAULT 'pending',
  "settlement_status" VARCHAR(24) NOT NULL DEFAULT 'pending',
  "failure_reason" VARCHAR(500),
  "reversed_at" TIMESTAMPTZ(6),
  "reversal_reference" VARCHAR(128),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "fam_conversion_transactions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "fam_conv_tx_quote_fk" FOREIGN KEY ("quote_id") REFERENCES "fam_conversion_quotes"("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "fam_conversion_transactions_quote_id_key" ON "fam_conversion_transactions"("quote_id");
CREATE UNIQUE INDEX IF NOT EXISTS "fam_conversion_transactions_idempotency_key_key" ON "fam_conversion_transactions"("idempotency_key");
CREATE UNIQUE INDEX IF NOT EXISTS "fam_conversion_transactions_fam_debit_reference_key" ON "fam_conversion_transactions"("fam_debit_reference");
CREATE UNIQUE INDEX IF NOT EXISTS "fam_conversion_transactions_farm_credit_reference_key" ON "fam_conversion_transactions"("farm_credit_reference");
CREATE INDEX IF NOT EXISTS "fam_conv_tx_user_idx" ON "fam_conversion_transactions"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "fam_conv_tx_status_idx" ON "fam_conversion_transactions"("status", "created_at" DESC);

-- Seed default Community Group & Official Announcements Channel
INSERT INTO "community_groups" ("slug", "name", "description", "group_type", "pinned_notice", "rules_text")
VALUES
  (
    'farm-community',
    'FARM Community',
    'Official public group chat for authenticated FARM members.',
    'public_chat',
    'Welcome to FARM Community! Be respectful, never share private keys, passwords, or personal contact details, and beware of impersonators.',
    '1. Be respectful to all members.
2. No spam, scams, fake giveaways, or unsolicited promotions.
3. Never impersonate FARM staff or verified businesses.
4. Never share passwords, OTPs, seed phrases, or private personal data.
5. Report suspicious messages to moderators.'
  ),
  (
    'farm-announcements',
    'FARM Announcements',
    'Official FARM platform updates and announcements published by authorised FARM administrators.',
    'announcements',
    'Official FARM Announcements — read-only channel for verified platform updates.',
    'Only authorised FARM administrators may publish announcements in this channel.'
  )
ON CONFLICT ("slug") DO NOTHING;

-- Seed approved Campaign Categories
INSERT INTO "campaign_categories" ("code", "name", "description", "active", "sort_order")
VALUES
  ('product_promotion', 'Product Promotion', 'Promote legitimate products and services to FARM members.', true, 1),
  ('app_awareness_testing', 'App Awareness & Testing', 'App onboarding, feature exploration, and constructive usability testing.', true, 2),
  ('customer_acquisition', 'Customer Acquisition', 'Verified customer sign-ups and legitimate onboarding actions.', true, 3),
  ('referrals', 'Referrals', 'Genuine peer-to-peer referrals complying with FARM anti-fraud rules.', true, 4),
  ('surveys_feedback', 'Surveys & Feedback', 'Market research, user surveys, and honest product feedback.', true, 5),
  ('education_awareness', 'Education & Awareness', 'Educational guides, quizzes, and community awareness initiatives.', true, 6),
  ('content_creation', 'Content Creation', 'Original creative content, tutorials, and authentic reviews.', true, 7),
  ('event_promotion', 'Event Promotion', 'Event registration, attendance, and community workshops.', true, 8)
ON CONFLICT ("code") DO NOTHING;

-- Seed authoritative FAM Conversion config (DISABLED by default until admin configures & funds liquidity)
INSERT INTO "fam_conversion_config" ("code", "conversion_enabled", "min_fam", "max_fam", "daily_user_cap_fam", "fee_bps", "quote_ttl_seconds", "settlement_mode", "paused_reason")
VALUES ('default', false, 10, 50000, 100000, 0, 300, 'ledger_internal', 'Disabled by default until authorised admin configures rate and verifies liquidity.')
ON CONFLICT ("code") DO NOTHING;
