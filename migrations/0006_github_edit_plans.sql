CREATE TABLE IF NOT EXISTS github_edit_plans (
  id TEXT PRIMARY KEY,
  telegram_user_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  commit_message TEXT NOT NULL,
  pr_title TEXT NOT NULL,
  pr_body TEXT NOT NULL,
  summary TEXT NOT NULL,
  diff_text TEXT NOT NULL,
  files_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_github_edit_plans_pending
  ON github_edit_plans (telegram_user_id, conversation_id, status, expires_at);
