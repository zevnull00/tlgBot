CREATE TABLE IF NOT EXISTS github_file_cache (
  repository TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  content_chars INTEGER NOT NULL DEFAULT 0,
  cached_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (repository, commit_sha, path)
);

CREATE INDEX IF NOT EXISTS idx_github_file_cache_cached_at
  ON github_file_cache (cached_at);
