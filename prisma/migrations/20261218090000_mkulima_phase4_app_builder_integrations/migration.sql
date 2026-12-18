-- Mkulima AI Phase 4: App Builder & Connect Apps

-- 1. App Builder tables
CREATE TABLE IF NOT EXISTS "mk_projects" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "name" VARCHAR(160) NOT NULL,
  "slug" VARCHAR(160) NOT NULL,
  "project_type" VARCHAR(32) NOT NULL DEFAULT 'website',
  "description" TEXT,
  "status" VARCHAR(24) NOT NULL DEFAULT 'draft',
  "preview_url" TEXT,
  "deploy_url" TEXT,
  "platform_notice" TEXT NOT NULL DEFAULT 'Web preview only — not a published native mobile app. Native iOS/Android publishing requires a separate build and app-store submission workflow.',
  "current_version" INTEGER NOT NULL DEFAULT 1,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_projects_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_projects_user_slug_key" ON "mk_projects"("user_id", "slug");
CREATE INDEX IF NOT EXISTS "mk_projects_user_updated_idx" ON "mk_projects"("user_id", "updated_at" DESC);

CREATE TABLE IF NOT EXISTS "mk_project_files" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "project_id" UUID NOT NULL,
  "file_path" VARCHAR(255) NOT NULL,
  "language" VARCHAR(32) NOT NULL DEFAULT 'text',
  "content" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_project_files_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_project_files_project_path_key" ON "mk_project_files"("project_id", "file_path");
CREATE INDEX IF NOT EXISTS "mk_project_files_project_idx" ON "mk_project_files"("project_id");

CREATE TABLE IF NOT EXISTS "mk_project_revisions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "project_id" UUID NOT NULL,
  "version" INTEGER NOT NULL,
  "prompt" TEXT,
  "summary" VARCHAR(500) NOT NULL,
  "files_snapshot_json" JSONB NOT NULL,
  "reservation_id" UUID,
  "billing_record_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_project_revisions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_project_revisions_project_version_key" ON "mk_project_revisions"("project_id", "version");
CREATE INDEX IF NOT EXISTS "mk_project_revisions_project_created_idx" ON "mk_project_revisions"("project_id", "created_at" DESC);

-- 2. Connect Apps tables
CREATE TABLE IF NOT EXISTS "mk_integrations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "slug" VARCHAR(64) NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "category" VARCHAR(64) NOT NULL,
  "auth_type" VARCHAR(24) NOT NULL,
  "description" VARCHAR(500) NOT NULL,
  "icon" VARCHAR(64) NOT NULL DEFAULT 'extension',
  "scopes_json" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "sensitive_actions_json" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "is_enabled" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_integrations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_integrations_slug_key" ON "mk_integrations"("slug");
CREATE INDEX IF NOT EXISTS "mk_integrations_enabled_cat_idx" ON "mk_integrations"("is_enabled", "category");

CREATE TABLE IF NOT EXISTS "mk_user_connections" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "integration_id" UUID NOT NULL,
  "display_name" VARCHAR(160) NOT NULL,
  "status" VARCHAR(24) NOT NULL DEFAULT 'connected',
  "base_url" VARCHAR(512),
  "metadata_json" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_user_connections_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_user_connections_user_status_idx" ON "mk_user_connections"("user_id", "status");
CREATE INDEX IF NOT EXISTS "mk_user_connections_user_integration_idx" ON "mk_user_connections"("user_id", "integration_id");

CREATE TABLE IF NOT EXISTS "mk_oauth_tokens" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "connection_id" UUID NOT NULL,
  "encrypted_access_token" TEXT,
  "encrypted_refresh_token" TEXT,
  "encrypted_api_key" TEXT,
  "token_type" VARCHAR(32) NOT NULL DEFAULT 'Bearer',
  "scopes_json" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "expires_at" TIMESTAMPTZ(6),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_oauth_tokens_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_oauth_tokens_connection_id_key" ON "mk_oauth_tokens"("connection_id");

CREATE TABLE IF NOT EXISTS "mk_tool_permissions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "connection_id" UUID NOT NULL,
  "action_key" VARCHAR(100) NOT NULL,
  "allowed" BOOLEAN NOT NULL DEFAULT true,
  "requires_confirmation" BOOLEAN NOT NULL DEFAULT false,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_tool_permissions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mk_tool_permissions_conn_action_key" ON "mk_tool_permissions"("connection_id", "action_key");
CREATE INDEX IF NOT EXISTS "mk_tool_permissions_conn_idx" ON "mk_tool_permissions"("connection_id");

CREATE TABLE IF NOT EXISTS "mk_tool_logs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "connection_id" UUID NOT NULL,
  "action_key" VARCHAR(100) NOT NULL,
  "status" VARCHAR(32) NOT NULL,
  "request_summary" TEXT,
  "response_summary" TEXT,
  "error_message" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mk_tool_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mk_tool_logs_user_created_idx" ON "mk_tool_logs"("user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mk_tool_logs_conn_created_idx" ON "mk_tool_logs"("connection_id", "created_at" DESC);

-- 3. Idempotently seed the 9 supported Connect Apps integrations
INSERT INTO "mk_integrations" ("slug", "name", "category", "auth_type", "description", "icon", "scopes_json", "sensitive_actions_json", "is_enabled")
VALUES
  ('google-drive', 'Google Drive', 'storage', 'oauth2', 'Read, search, and manage files and folders in your Google Drive.', 'cloud_queue', '["https://www.googleapis.com/auth/drive.readonly","https://www.googleapis.com/auth/drive.file"]'::jsonb, '["delete_data","share_external"]'::jsonb, true),
  ('gmail', 'Gmail', 'communication', 'oauth2', 'Search threads, read emails, draft replies, and send emails with confirmation.', 'mail_outline', '["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/gmail.send"]'::jsonb, '["send_message","delete_data"]'::jsonb, true),
  ('google-calendar', 'Google Calendar', 'productivity', 'oauth2', 'Check availability, view upcoming events, and schedule or cancel meetings.', 'calendar_today', '["https://www.googleapis.com/auth/calendar.readonly","https://www.googleapis.com/auth/calendar.events"]'::jsonb, '["delete_data","send_message"]'::jsonb, true),
  ('github', 'GitHub', 'developer', 'oauth2', 'Browse repositories, issues, and pull requests, or publish branches with confirmation.', 'code', '["repo","read:user"]'::jsonb, '["publish_deploy","delete_data"]'::jsonb, true),
  ('shopify', 'Shopify', 'commerce', 'oauth2', 'Inspect store products, orders, and inventory, or update listings with confirmation.', 'storefront', '["read_products","read_orders","write_products"]'::jsonb, '["purchase","delete_data","publish_deploy"]'::jsonb, true),
  ('notion', 'Notion', 'productivity', 'oauth2', 'Search pages and databases, summarize notes, and append structured content.', 'description', '["read_content","update_content","insert_content"]'::jsonb, '["delete_data"]'::jsonb, true),
  ('slack', 'Slack', 'communication', 'oauth2', 'Read channel context and send messages to team channels with confirmation.', 'forum', '["channels:read","channels:history","chat:write"]'::jsonb, '["send_message","delete_data"]'::jsonb, true),
  ('custom-api', 'Custom REST API', 'developer', 'custom_api', 'Connect any HTTPS REST API using an encrypted API key or bearer token.', 'api', '["read","write"]'::jsonb, '["send_message","purchase","delete_data","publish_deploy"]'::jsonb, true),
  ('mcp-server', 'MCP Server', 'developer', 'mcp', 'Connect a Model Context Protocol (MCP) server over HTTPS for custom tools.', 'hub', '["tools:list","tools:call"]'::jsonb, '["send_message","purchase","delete_data","publish_deploy"]'::jsonb, true)
ON CONFLICT ("slug") DO NOTHING;
