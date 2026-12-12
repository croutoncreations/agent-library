-- NULL means no verified coverage, -1 means the text object was missing.
ALTER TABLE artifact_search_keys ADD COLUMN indexed_bytes INTEGER DEFAULT NULL;
ALTER TABLE artifact_search_keys ADD COLUMN coverage_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE artifact_search_keys ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE artifact_search_keys ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE artifact_search_state ADD COLUMN repair_cursor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE artifact_search_state ADD COLUMN coverage_cursor TEXT NOT NULL DEFAULT '';
-- A rolled-back writer can reindex the same revision and title without recording coverage.
CREATE TRIGGER IF NOT EXISTS search_legacy_writer
AFTER UPDATE OF revision_id, sha256, indexed_title ON artifact_search_keys
WHEN NEW.coverage_epoch = OLD.coverage_epoch
BEGIN
  UPDATE artifact_search_keys SET indexed_bytes=NULL, retry_at=0, failure_count=0
  WHERE search_id=NEW.search_id;
END;
CREATE INDEX IF NOT EXISTS search_unverified ON artifact_search_keys(artifact_id,retry_at)
WHERE indexed_bytes IS NULL OR indexed_bytes<0;
