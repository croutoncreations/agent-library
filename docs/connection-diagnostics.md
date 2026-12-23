# Connection diagnostics implementation

`connection_info` (both MCP implementations), `GET /v1/connection-info`
(API keys) and `GET /v1/app/connection-info` (App Connect) report only the
request's authenticated connection. There is no identity parameter. Existing
live authorization, project scope and rate limiting run before diagnostics.
OAuth uses the same connection projects and token/project write intersection
as `list_projects`; keys use `verifyApiKey`; legacy grants use `authenticate`
and `listProjects`; publishers use `livePublisher` and their sole destination. Their write flag also calls the existing `assertStillAuthorized` gate, so a missing/foreign destination folder reports blocked writes while authorized metadata reads remain available. A disabled app gets no diagnostic: `connection-info` answers `401` like every other publisher route.
Only IDs, labels, permitted project metadata, capabilities and timestamps are
serialized; credential records, owner identity and secrets never enter results.

The serializer lives in the service layer (`packages/core/src/service.js`, `connectionInfo` and `legacyConnectionInfo`); the UI is in `packages/core/src/web/app.js.txt`.

Owner summaries describe saved access, status and safe IDs. They neither probe
clients nor promise a successful read/write. Existing disconnect, replacement
and project-selection controls remain explicit owner actions. Diagnostics add
no document, grant, audit-content or trace writes; ordinary authentication/rate
telemetry may still run.

## OAuth MCP activity

The OAuth endpoint accepts [per-request discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)
and direct tool requests for MCP 2026-07-28. Older clients still use `initialize`.
Discovery and tool lists are private to the current grant with zero cache lifetime.

The owner sees the latest authenticated discovery, initialization, tool listing
or recognized tool request that passed the protocol and rate checks. The time
is approximate because updates within a minute are coalesced. A tool can still
fail after the activity is recorded. Older records with client information
and no timestamp show that a client initialized. No backfill is required.

Set the optional Worker variable `MCP_DIAGNOSTICS` to `"1"` for temporary
troubleshooting. Each request reaching the OAuth MCP handler emits an
`oauth_mcp` line with allowlisted method and version labels, HTTP status,
JSON-RPC error code and tool error flag. Earlier OAuth middleware failures
are outside this handler. These lines omit tokens, IDs, arguments, tool names
and client-provided text. Logging is off by default. No schema change is needed.

## Verification

Test infrastructure only: the optional `AGENT_LIBRARY_TEST_PORT_OFFSET` environment variable accepts only 0, 3000 or 6000, selecting disjoint listener ranges for concurrent worktrees; it is not a Worker setting.
Previous Workers remain compatible because storage is unchanged.

Verification: `test/connection-diagnostics.test.mjs` uses real local Wrangler,
D1, OAuth consent, official MCP SDK and Chrome with synthetic data. It checks
mixed read/write scope, identical labels with distinct IDs, scope removal,
expiry/revocation, bounded safe output, no document/revision/audit mutation,
publisher-only destination, disabled apps, missing/foreign folders, owner ID/copy comparison and UI states. The browser harness waits for the selected SPA tab before toggling its filter; hash navigation alone does not establish that the new controls have rendered. Screenshots
are written under `tmp/proof-of-work/connection-diagnostics/`.

Limitations: no remote client correlation challenge, local configuration
inspection, content/write/transfer probes, successful-operation history or
production authentication test. Null activity means unavailable. Publisher
expiry is not recorded; reader expiry describes its grant, not the access token.
See [setup and examples](agent-setup.md#check-which-connection-your-agent-is-using).
