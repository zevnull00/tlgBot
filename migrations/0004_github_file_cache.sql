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

CREATE TABLE IF NOT EXISTS github_repo_index (
  repository TEXT NOT NULL,
  ref_name TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  tree_sha TEXT NOT NULL,
  tree_json TEXT NOT NULL,
  file_count INTEGER NOT NULL DEFAULT 0,
  tree_truncated INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (repository, ref_name, commit_sha)
);

CREATE INDEX IF NOT EXISTS idx_github_repo_index_indexed_at
  ON github_repo_index (indexed_at);
