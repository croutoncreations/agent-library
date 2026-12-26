-- Refresh-token grace (src/oauth-renewal/single-use-gate.js). One row per OAuth grant records its latest refresh
-- rotation in strongly consistent D1, so the token endpoint can tell a lost response (the previous token comes back
-- before its successor was ever used) from a replay (the previous token comes back after its successor was used).
-- Hashes are sha256("refresh_token:" + token), the same claim hash as oauth_code_redemptions.code_hash; no token
-- values are stored. Additive and retry-safe: a new table only. Older Workers never read or write it.
CREATE TABLE IF NOT EXISTS oauth_refresh_rotations (
  grant_key TEXT PRIMARY KEY,          -- the provider's KV key, "grant:<userId>:<grantId>"
  previous_hash TEXT NOT NULL,         -- the token the latest rotation replaced
  successor_hash TEXT NOT NULL,        -- the token the latest rotation issued
  rotated_at INTEGER NOT NULL,         -- ms; the previous token is accepted only for publishers 5–60 seconds after this
  earlier_previous_hash TEXT,          -- the token before previous_hash, whose successor has now been used
  grace_claimed_at INTEGER,            -- ms; set once when the previous token was accepted instead of its successor
  grace_request_id TEXT,               -- the winning grace claim (pairs it with its audit row)
  burned_hash TEXT                     -- the unused successor made invalid by that grace acceptance
);
