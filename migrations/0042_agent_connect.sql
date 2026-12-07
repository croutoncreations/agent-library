-- Additive, retry-safe: an agent that starts a device sign-in itself (agent connect, docs/agent-setup.md#agents-without-mcp)
-- gives its name, shown on the approval page and used as the key's label. Requests without a name are the CLI's, as
-- before. The previous Worker ignores the column and the index.
ALTER TABLE cli_device_requests ADD COLUMN client_name TEXT;
-- The agent's status check finds its request by the hash of the key it holds.
CREATE INDEX IF NOT EXISTS cli_device_token ON cli_device_requests(token_hash);
