-- Additive, retry-safe: per-person onboarding state (docs/onboarding.md). Progress itself is derived from real data
-- (projects, connections, agent writes); only what can't be derived is kept: when guided setup finished or the setup
-- banner was dismissed, the welcome document, the agents the person said they use, and the installation's onboarding
-- emails (which were sent or skipped, the unsubscribe token, which only allows turning those emails off, and whether the
-- person did). The previous Worker ignores it.
CREATE TABLE IF NOT EXISTS onboarding (
  principal_id TEXT PRIMARY KEY REFERENCES principals(id),
  welcome_project_id TEXT,
  welcome_artifact_id TEXT,
  agents TEXT NOT NULL DEFAULT '[]',
  setup_done_at TEXT,
  dismissed_at TEXT,
  emails_sent TEXT NOT NULL DEFAULT '[]',
  email_token TEXT,
  emails_off_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS onboarding_email_token ON onboarding(email_token);
