# CLI device authorization

The CLI uses `/v1` API credentials, not the MCP OAuth audience. Browser login and remote/headless login use the same device-code interaction. No new identity provider, redirect URI or cloud resource is needed.

1. The CLI generates 32 random bytes as a standard `alk_…` key locally. It POSTs `{token_hash: <SHA-256 of the whole key>, email?: <expected account>}` to `/v1/auth/device` on the machine host. No bearer token or cookie is sent.
2. The response contains `device_code`, `user_code` (`ABCD-2345`), `verification_uri`, `verification_uri_complete`, `expires_in:600` and `interval:5`. The complete URI points at the app’s `/#/cli/CODE` route. The CLI may open it or let the user copy it to another device.
3. The browser signs in through the existing app. A person confirms that the displayed code matches their CLI, selects one workspace’s projects and access, and chooses the key lifetime. Nothing is selected by default. Approval is `POST /api/cli/device/CODE/approve {confirm_code:true, projects:[{project_id,access}], lifetime_days}` with the existing session and CSRF token. Cancel uses `…/deny`. `GET /api/cli/device/CODE` returns the pending status and the authenticated account’s email. An expected-account mismatch refuses approval.
4. The CLI polls `POST /v1/auth/device/poll {device_code}`. Pending responses use `error.code:authorization_pending`; excessive polling returns `slow_down` with an increased interval. Denial is `access_denied`; expiry/unknown is `expired_token`. Approved responses contain status, account email and credential ID/expiry, never the key. The CLI already has its key and checks the account before marking the profile authenticated.

This is a device-code authorization interaction for API keys, not an RFC 8628 OAuth token endpoint. In particular, no refresh token is issued; API-key expiry and replacement apply.

Migration `0040_cli_device.sql` is additive and retry-safe. Device and user codes are stored hashed; the request holds only the client key’s hash. Human approval, live project roles, active-workspace checks, plan lifetime/agent limits and one-time request consumption are guarded in the key-creation transaction. Concurrent approvals create at most one key. Repeated polls do not create keys and allow recovery from a lost poll response.

Requests expire after ten minutes and the existing cron deletes at most 5,000 expired requests per run. Public request creation defaults to 10/minute/IP (`RATE_CLI_STARTS_PER_MIN`, positive integer up to four digits, overrides for installations/test harnesses). Polling is limited to 120/minute/IP plus the per-request interval. Browser Origin and Cookie headers are refused on the unauthenticated machine endpoints. Approval uses the app host’s existing same-origin/CSRF controls.

`GET /v1/me` reports the API key creator’s verified stored account email; `/v1/connection-info` retains its safe-to-share, email-free shape. It is diagnostic identity, not an authorization input. Never log credentials or use a URL as proof of authorization.

The CLI’s REST support also permits supported binary upload types through the existing uploader and adds guarded `PATCH /v1/projects/:p/files/:id` for metadata/trash/untrash. Required review, source protection, expected metadata versions, scope, idempotency and quotas are unchanged. Folder organization remains human-admin only. There is no agent purge endpoint.

Tests: `test/cli-support.test.mjs` uses the real local Worker and Chrome, including wrong accounts, CSRF, denied and expired requests, concurrent approval, binary integrity, stale metadata and revocation. `test/cli-device-cleanup.test.mjs` checks bounded expiry cleanup. CLI tests and its real-Worker integration cover local key generation, private persistence, code display, identity matching and resumption.
