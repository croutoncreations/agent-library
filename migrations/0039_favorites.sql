-- Favorites stored per person on the server (docs/architecture.md#favorites), so every client (any browser, API-key apps)
-- shares them. principal_id is always the human: the signed-in person, or the creator of an API key. Rows are only
-- metadata: a favorite is listed only while its document is readable by the caller (live membership or key scope, not
-- trashed, published), so stale rows are hidden, not leaked. The project purge removes a project's rows.
-- Additive and retry-safe: a previous Worker never reads the table, so rolling back the Worker only hides favorites.
CREATE TABLE IF NOT EXISTS favorites (
  principal_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (principal_id, artifact_id)
);
CREATE INDEX IF NOT EXISTS favorites_principal ON favorites(principal_id, created_at);
CREATE INDEX IF NOT EXISTS favorites_project ON favorites(project_id);
