-- Link each rotated refresh session to the session that replaced it, so a
-- client that never received the rotated pair can recover without SMS.
ALTER TABLE "user_sessions" ADD COLUMN IF NOT EXISTS "replaced_by_id" UUID;
CREATE INDEX IF NOT EXISTS "user_sessions_replaced_by_id_idx" ON "user_sessions" ("replaced_by_id");
