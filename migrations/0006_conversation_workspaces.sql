ALTER TABLE conversations ADD COLUMN workspace_type TEXT NOT NULL DEFAULT 'chat';

UPDATE conversations
SET workspace_type = CASE
  WHEN github_repository IS NOT NULL AND github_repository != '' THEN 'github'
  ELSE 'chat'
END;

CREATE INDEX IF NOT EXISTS idx_conversations_workspace
  ON conversations (telegram_user_id, workspace_type, updated_at DESC);
