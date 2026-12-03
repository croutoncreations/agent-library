-- Where a new account came from (docs/architecture.md#sign-up-source), written once when core creates the person:
-- how they signed in (provider), which surface they signed up on (app, an assistant's connect page, App Connect), the
-- connecting client's name and return host for assistant sign-ups, whether an invitation let them in, and the UTM
-- tags and referring site the browser arrived with (bounded, never a URL path or query). For counting sign-ups by
-- source and conversion later; nothing reads it for authorization.
-- Additive and retry-safe: a previous Worker never reads or writes the table, so rolling back only stops new rows.
CREATE TABLE IF NOT EXISTS signup_sources (
  principal_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  method TEXT,
  surface TEXT NOT NULL,
  client_name TEXT,
  client_host TEXT,
  invited INTEGER NOT NULL DEFAULT 0,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  utm_term TEXT,
  utm_content TEXT,
  referrer_host TEXT,
  landing_path TEXT
);
CREATE INDEX IF NOT EXISTS signup_sources_created ON signup_sources(created_at);
