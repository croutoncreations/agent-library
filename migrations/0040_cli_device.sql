-- Additive, retry-safe device authorization. No plaintext API credentials are stored.
CREATE TABLE IF NOT EXISTS cli_device_requests (
  id TEXT PRIMARY KEY,
  device_hash TEXT NOT NULL UNIQUE,
  user_hash TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL,
  expected_email TEXT,
  created_ip TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_poll_at INTEGER NOT NULL DEFAULT 0,
  poll_interval INTEGER NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied')),
  credential_id TEXT,
  approved_by TEXT
);
CREATE INDEX IF NOT EXISTS cli_device_expiry ON cli_device_requests(expires_at);

-- Only a new device approval shares account identity with that connection.
ALTER TABLE api_credentials ADD COLUMN device_login INTEGER NOT NULL DEFAULT 0;
