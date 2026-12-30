-- Project-level sharing / guest invitations (Priority 4A). Additive and retry-safe.
-- Allows a project/workspace admin or owner (including a Personal workspace owner) to share a single project
-- with collaborators as 'member' or 'viewer' without adding them to the workspace.
-- Accepted guests receive a row in project_members (created in 0018_workspaces.sql) without a workspace_members row.

CREATE TABLE IF NOT EXISTS project_invites (
  id TEXT PRIMARY KEY,                     -- pinv_…
  project_id TEXT NOT NULL REFERENCES projects(id),
  email TEXT NOT NULL,                     -- lower-cased
  role TEXT NOT NULL CHECK (role IN ('member','viewer')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT NOT NULL REFERENCES principals(id),
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  accepted_by TEXT REFERENCES principals(id),
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS project_invites_project ON project_invites(project_id);
CREATE INDEX IF NOT EXISTS project_invites_email ON project_invites(email);
CREATE INDEX IF NOT EXISTS project_members_principal ON project_members(principal_id);
