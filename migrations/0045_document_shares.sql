-- One-off / limited document-level read-only share links (Priority 4B). Additive and retry-safe.
-- Only the SHA-256 hash of the share token is stored. Links are read-only, optionally expiring,
-- revocable at any time, and serve only the single shared artifact.

CREATE TABLE IF NOT EXISTS document_shares (
  id TEXT PRIMARY KEY,                     -- dsh_…
  project_id TEXT NOT NULL REFERENCES projects(id),
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at TEXT NOT NULL,
  expires_at INTEGER,                      -- epoch ms; NULL = no expiration until revoked
  revoked_at INTEGER,
  last_accessed_at INTEGER
);
CREATE INDEX IF NOT EXISTS document_shares_artifact ON document_shares(project_id, artifact_id);
