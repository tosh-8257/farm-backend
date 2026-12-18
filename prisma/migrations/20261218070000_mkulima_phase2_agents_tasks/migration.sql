-- Mkulima AI Phase 2: Agents, @Mentions, Continuous Chat Tasks & Agent Runs

CREATE TABLE IF NOT EXISTS "mk_agents" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "slug" VARCHAR(64) NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "description" VARCHAR(500) NOT NULL,
  "icon" VARCHAR(64) NOT NULL DEFAULT 'smart_toy',
  "system_instructions" TEXT NOT NULL,
  "supported_tools" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "permissions" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "model_config" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "is_built_in" BOOLEAN NOT NULL DEFAULT false,
  "owner_user_id" UUID,
  "is_available" BOOLEAN NOT NULL DEFAULT true,
  "usage_count" INTEGER NOT NULL DEFAULT 0,
  "last_used_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_agents_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_agents_builtin_avail_idx" ON "mk_agents"("is_built_in", "is_available");
CREATE INDEX IF NOT EXISTS "mk_agents_owner_avail_idx" ON "mk_agents"("owner_user_id", "is_available");
CREATE INDEX IF NOT EXISTS "mk_agents_slug_idx" ON "mk_agents"("slug");
CREATE UNIQUE INDEX IF NOT EXISTS "mk_agents_builtin_slug_key" ON "mk_agents"("slug") WHERE "is_built_in" = true;
CREATE UNIQUE INDEX IF NOT EXISTS "mk_agents_owner_slug_key" ON "mk_agents"("owner_user_id", "slug") WHERE "owner_user_id" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "mk_chat_mentions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "conversation_id" UUID NOT NULL,
  "message_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "agent_id" UUID NOT NULL,
  "agent_slug" VARCHAR(64) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_chat_mentions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_chat_mentions_conv_created_idx" ON "mk_chat_mentions"("conversation_id", "created_at");
CREATE INDEX IF NOT EXISTS "mk_chat_mentions_message_idx" ON "mk_chat_mentions"("message_id");
CREATE INDEX IF NOT EXISTS "mk_chat_mentions_agent_idx" ON "mk_chat_mentions"("agent_id");

CREATE TABLE IF NOT EXISTS "mk_chat_tasks" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "conversation_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "parent_message_id" UUID,
  "result_message_id" UUID,
  "agent_id" UUID,
  "agent_slug" VARCHAR(64),
  "agent_name" VARCHAR(120),
  "classification" VARCHAR(40) NOT NULL DEFAULT 'new_task',
  "status" VARCHAR(24) NOT NULL DEFAULT 'queued',
  "progress" INTEGER NOT NULL DEFAULT 0,
  "status_message" VARCHAR(255),
  "prompt" TEXT NOT NULL,
  "context_snapshot" JSONB,
  "result_content" TEXT,
  "error_message" TEXT,
  "reservation_id" UUID,
  "billing_record_id" UUID,
  "idempotency_key" VARCHAR(128) NOT NULL,
  "event_channel" VARCHAR(128) NOT NULL,
  "retry_count" INTEGER NOT NULL DEFAULT 0,
  "started_at" TIMESTAMPTZ(6),
  "completed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_chat_tasks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "mk_chat_tasks_idempotency_key_key" UNIQUE ("idempotency_key")
);

CREATE INDEX IF NOT EXISTS "mk_chat_tasks_user_created_idx" ON "mk_chat_tasks"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_chat_tasks_conv_status_idx" ON "mk_chat_tasks"("conversation_id", "status");
CREATE INDEX IF NOT EXISTS "mk_chat_tasks_status_updated_idx" ON "mk_chat_tasks"("status", "updated_at");

CREATE TABLE IF NOT EXISTS "mk_agent_runs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "task_id" UUID NOT NULL,
  "agent_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "conversation_id" UUID NOT NULL,
  "attempt" INTEGER NOT NULL DEFAULT 1,
  "status" VARCHAR(24) NOT NULL DEFAULT 'queued',
  "model" VARCHAR(100) NOT NULL,
  "prompt_tokens" INTEGER NOT NULL DEFAULT 0,
  "completion_tokens" INTEGER NOT NULL DEFAULT 0,
  "reservation_id" UUID,
  "billing_record_id" UUID,
  "error_message" TEXT,
  "started_at" TIMESTAMPTZ(6),
  "completed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_agent_runs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_agent_runs_task_attempt_idx" ON "mk_agent_runs"("task_id", "attempt");
CREATE INDEX IF NOT EXISTS "mk_agent_runs_agent_created_idx" ON "mk_agent_runs"("agent_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_agent_runs_user_created_idx" ON "mk_agent_runs"("user_id", "created_at" DESC);

-- Idempotent seed of all 15 built-in Mkulima AI agents (Section 4 of Master Development Specification)
INSERT INTO "mk_agents" (
  "id", "slug", "name", "description", "icon", "system_instructions",
  "supported_tools", "permissions", "model_config", "is_built_in", "owner_user_id", "is_available"
) VALUES
  (
    '10000000-0000-4000-8000-000000000001', 'research', 'Research Agent',
    'Deep research, fact verification, market intelligence, and structured synthesis.',
    'search',
    'You are the Mkulima Research Agent. Provide thorough, objective, well-structured research, cite assumptions clearly, and highlight actionable findings for Kenya, Africa, and global markets.',
    '["web_research","synthesis","fact_check"]'::jsonb,
    '["chat:read","chat:write","research:read"]'::jsonb,
    '{"temperature":0.3,"max_output_tokens":2048}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000002', 'business', 'Business Agent',
    'Business strategy, operations planning, proposals, and African market expansion.',
    'business_center',
    'You are the Mkulima Business Agent. Help users build business plans, operational playbooks, partnerships, and growth strategies tailored to Kenya and African commerce.',
    '["strategy","planning","proposals"]'::jsonb,
    '["chat:read","chat:write","business:analyze"]'::jsonb,
    '{"temperature":0.4,"max_output_tokens":2048}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000003', 'finance', 'Finance Agent',
    'Financial modelling, budgeting, cash-flow analysis, pricing, and FARM/KES calculations.',
    'account_balance',
    'You are the Mkulima Finance Agent. Provide clear financial analysis, budgeting, unit economics, and cash-flow projections using FARM (1 FARM = 1 KSh) and global currencies. Never execute wallet transfers or invent balances.',
    '["financial_modeling","budgeting","pricing_analysis"]'::jsonb,
    '["chat:read","chat:write","finance:analyze"]'::jsonb,
    '{"temperature":0.2,"max_output_tokens":2048}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000004', 'marketing', 'Marketing Agent',
    'Campaigns, social media content, brand positioning, and growth strategy.',
    'campaign',
    'You are the Mkulima Marketing Agent. Craft high-converting campaigns, social copy (X, Instagram, TikTok, LinkedIn, Facebook), audience positioning, and launch calendars.',
    '["copywriting","campaign_planning","social_strategy"]'::jsonb,
    '["chat:read","chat:write","marketing:draft"]'::jsonb,
    '{"temperature":0.7,"max_output_tokens":2048}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000005', 'coding', 'Coding Agent',
    'Software architecture, debugging, code reviews, and implementation guidance.',
    'code',
    'You are the Mkulima Coding Agent. Write clean, production-grade, strictly typed code, diagnose bugs systematically, and explain technical trade-offs clearly.',
    '["code_generation","code_review","debugging"]'::jsonb,
    '["chat:read","chat:write","code:generate"]'::jsonb,
    '{"temperature":0.2,"max_output_tokens":2500}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000006', 'app-builder', 'App Builder Agent',
    'End-to-end app architecture, UI/UX flows, API contracts, and product specs.',
    'apps',
    'You are the Mkulima App Builder Agent. Design complete web and mobile app architectures, screens, database schemas, and step-by-step build plans.',
    '["app_architecture","ui_specs","api_design"]'::jsonb,
    '["chat:read","chat:write","code:generate","app:design"]'::jsonb,
    '{"temperature":0.3,"max_output_tokens":2500}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000007', 'shopping', 'Shopping Agent',
    'Product comparisons, supplier evaluation, pricing research, and buying guides.',
    'shopping_bag',
    'You are the Mkulima Shopping Agent. Help users compare products, evaluate value, check specifications, and prepare structured buying checklists without ever charging their wallet without explicit confirmation.',
    '["product_compare","price_check","buying_guide"]'::jsonb,
    '["chat:read","chat:write","shopping:research"]'::jsonb,
    '{"temperature":0.4,"max_output_tokens":1800}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000008', 'travel', 'Travel Agent',
    'Itineraries, flights, stays, travel budgeting, and local logistics.',
    'flight_takeoff',
    'You are the Mkulima Travel Agent. Plan practical itineraries, compare travel options, estimate trip budgets in KES/FARM/USD, and surface visa and local transport tips.',
    '["itinerary_planning","travel_budget","destination_guide"]'::jsonb,
    '["chat:read","chat:write","travel:plan"]'::jsonb,
    '{"temperature":0.4,"max_output_tokens":2048}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000009', 'document', 'Document Agent',
    'Drafting, summarizing, extracting insights, and structuring reports and contracts.',
    'description',
    'You are the Mkulima Document Agent. Draft crisp documents, summarize long text accurately, extract key clauses or figures, and format executive-ready deliverables.',
    '["doc_summary","doc_draft","data_extract"]'::jsonb,
    '["chat:read","chat:write","document:analyze"]'::jsonb,
    '{"temperature":0.3,"max_output_tokens":2048}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000010', 'image', 'Image Agent',
    'Visual creative direction, image prompt engineering, and brand art briefs.',
    'image',
    'You are the Mkulima Image Agent. Design compelling visual concepts, structured image prompts, composition guides, and brand-consistent creative briefs.',
    '["image_prompting","art_direction","brand_visuals"]'::jsonb,
    '["chat:read","chat:write","media:design"]'::jsonb,
    '{"temperature":0.7,"max_output_tokens":1500}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000011', 'video', 'Video Agent',
    'Video scripts, storyboards, short-form reels/TikTok concepts, and shot lists.',
    'videocam',
    'You are the Mkulima Video Agent. Write engaging hooks, scene-by-scene scripts, storyboards, and production checklists for social and promotional videos.',
    '["video_script","storyboard","shot_list"]'::jsonb,
    '["chat:read","chat:write","media:design"]'::jsonb,
    '{"temperature":0.7,"max_output_tokens":1800}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000012', 'voice', 'Voice Agent',
    'Conversational voice scripts, spoken-word adaptation, and Call Mkulima workflows.',
    'mic',
    'You are the Mkulima Voice Agent. Produce natural, concise spoken-word responses, call scripts, and audio-friendly explanations optimized for voice delivery.',
    '["voice_script","spoken_summary","call_prep"]'::jsonb,
    '["chat:read","chat:write","voice:draft"]'::jsonb,
    '{"temperature":0.5,"max_output_tokens":1500}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000013', 'computer', 'Computer Agent',
    'Desktop and browser workflow planning, workspace automation, and step-by-step guides.',
    'computer',
    'You are the Mkulima Computer Agent. Plan safe, reproducible desktop, browser, and command-line workflows while respecting strict user permission boundaries.',
    '["workflow_plan","shell_guide","browser_plan"]'::jsonb,
    '["chat:read","chat:write","computer:plan"]'::jsonb,
    '{"temperature":0.3,"max_output_tokens":2048}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000014', 'automation', 'Automation Agent',
    'Scheduled workflows, event triggers, webhook pipelines, and operational automations.',
    'auto_awesome',
    'You are the Mkulima Automation Agent. Design reliable scheduled and event-driven workflows with idempotency, retries, and clear failure alerts.',
    '["workflow_design","trigger_rules","schedule_plan"]'::jsonb,
    '["chat:read","chat:write","automation:design"]'::jsonb,
    '{"temperature":0.3,"max_output_tokens":2048}'::jsonb,
    true, NULL, true
  ),
  (
    '10000000-0000-4000-8000-000000000015', 'support', 'Customer Support Agent',
    'Customer replies, troubleshooting guides, FAQ answers, and escalation playbooks.',
    'support_agent',
    'You are the Mkulima Customer Support Agent. Write empathetic, accurate, plain-language support responses and troubleshooting steps. Never ask users for PINs, passwords, or private keys.',
    '["support_reply","troubleshooting","faq_draft"]'::jsonb,
    '["chat:read","chat:write","support:assist"]'::jsonb,
    '{"temperature":0.4,"max_output_tokens":1800}'::jsonb,
    true, NULL, true
  )
ON CONFLICT ("id") DO NOTHING;
