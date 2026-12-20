ALTER TABLE conversations ADD COLUMN github_repository TEXT;
ALTER TABLE conversations ADD COLUMN github_ref TEXT NOT NULL DEFAULT 'main';

ALTER TABLE processed_updates ADD COLUMN lease_until TEXT;
ALTER TABLE processed_updates ADD COLUMN completed_at TEXT;

CREATE INDEX IF NOT EXISTS idx_processed_updates_status_lease
  ON processed_updates (status, lease_until);

CREATE TABLE IF NOT EXISTS conversation_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT,
  extracted_text TEXT NOT NULL,
  text_chars INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_conversation_files_recent
  ON conversation_files (conversation_id, created_at DESC);
