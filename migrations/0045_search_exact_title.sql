CREATE INDEX IF NOT EXISTS artifacts_exact_title ON artifacts(project_id, title COLLATE BINARY)
WHERE head_rev>0 AND trashed_at IS NULL;
