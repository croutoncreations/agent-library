# Connecting agents

Agents connect to your installation's MCP host (`MCP_HOST`). No account with any third-party service, SDK or gateway is required.

## MCP (preferred)

In your client's MCP or connector settings, add a remote server at `https://YOUR_MCP_HOST/mcp`. The client opens a sign-in page: sign in, pick which projects it may use, and choose read-only or edit for each (start with read-only). Give each agent its own connection, and disconnect it under **Connections** when you're done.

ChatGPT, Claude and Cursor work out of the box, as do local clients that use a `127.0.0.1`/`localhost` callback. Another hosted service, such as your own MCP gateway, needs its exact callback URL added to `OAUTH_EXTRA_REDIRECT_URIS` (or `extraRedirectUris` in `.self-host.json`). Wildcards are never accepted.

Tell the agent:

> Use Agent Library for files I should read or edit across devices. Start by listing the projects your connection permits. Keep Markdown as Markdown. Read the current revision before editing, include the expected revision and a fresh idempotency key for each new mutation, and preserve my changes on a conflict. Return the library's human-facing file URL. If a project I mention is missing or read-only, give me the `manage_access_url` from the error or from `list_projects`, then retry when I say it's done.

Templates: use `list_templates`, inspect a pinned revision with `read_artifact`, then `create_from_template` with an explicit date when required. Fill the independent copy using `save_markdown`. Template definitions are maintained by the owner. See [Document templates](templates.md).

Tools: `connection_info`, `list_projects`, `list_artifacts`, `search_artifacts` ([ranked search](ranked-search.md)), `list_changes` ([project changes](project-changes.md)), `read_artifact`, `read_file`, `create_markdown`, `save_markdown`, `upload_file`, `upload_begin`, `upload_finish`, `artifact_history`, `diff_revisions`, `restore_revision`, `restore_metadata`, `list_templates`, `create_from_template`, `list_folders` and `create_folder` ([folders](folders.md)) (plus `read_records` with App Connect enabled, and the review tools described under Review below). Read-only connections only see the read tools. Clients that can't do remote MCP with OAuth can use the HTTP API below.

### Adding a project later

You don't need to reconnect an app to give it another project. Use **Connections → Projects** on its card, pick apps right after creating a project, or open the link the agent gives you when it's blocked. The link only opens the page; you choose the access. An app approved for reading only must be reconnected to get Edit. Details: [Project access](connection-access.md).

### Files

Connections see files (images, PDFs, videos and other uploads), not just documents:

- **List:** `list_artifacts` returns documents and files. Each item has `kind` (files are `binary`), `mime`, `size`, `revision` and `web_url`. Filter with `kind: "binary"` or `mime_prefix` (for example `image/`).
- **Read** (Read access): `read_file` (or `read_artifact` on a file) returns metadata and a `download_url`, for the current version or a given `revision`. PNG, JPEG, WebP and GIF images up to 1 MiB also come back inline as MCP `image` content, so the model can see them. `download_url` is also sent as a `resource_link`. It is a capability for that one version: a plain GET with no Authorization header, Range supported. It expires after 10 minutes and stops working as soon as the connection is revoked or loses the project. It is not a share link; give people `web_url`. Files are served with the same content type, `nosniff` and sandbox CSP as in the app, and HTML or SVG never runs on the app origin.
- **Upload** (Edit access): `upload_begin` with `title` (new file) or `artifact_id` + `expected_revision` (new version; a stale revision gets `revision_conflict`), plus `mime`, exact `size`, `sha256` and a required `change_note`. Then HTTP PUT the raw bytes to the returned `put_url`, a single-upload link that needs no Authorization header and expires with the upload (15 minutes). Then call `upload_finish`, which verifies size, hash and file signature and publishes one version. History shows it with the connection and the note. Limits are the same as everywhere else: 5 MiB per file, the project quota, and the types in the README. Each connection can have one upload open at a time. Retries with the same idempotency key replay.
- **Upload in one call** (Edit access): `upload_file` takes the bytes as `content_base64` (up to 2 MiB decoded) with the same `title` or `artifact_id` + `expected_revision`, `mime` and `change_note`. It runs the same begin/PUT/finish steps on the server, so checks, quotas, history and retries are identical. It is meant for hosted agents that can't make HTTP requests; MCP request bodies for connections with files may be up to 3 MiB for this.
- **Rate limits:** each connection gets 20 changes and 60 reads per minute. Going over returns a tool error the agent can read: code `rate_limited`, `retry_after_seconds`, `limit_per_minute`, and a message saying to wait and retry the same call.

Connections approved before files were offered (including a consent page opened before the upgrade and submitted after it) keep documents only, as their consent page said: files are absent for every tool, including history, diff and restore. Connections marks them **Documents only**. Reconnect the app to include files.

## Command line

The [`al` CLI](https://github.com/croutoncreations/agent-library-cli) can use an existing API key from **Connections → API keys**. On this self-hosted Worker, use `--token-stdin` and omit `--email`. Browser device sign-in requires a server with the device authorization endpoints.

Replace the example host and secret-manager command with your own. The CLI stores the key in its local profile.

```sh
my-secret-manager read agent-library | al --profile self-host --host https://mcp.library.example.com auth login --token-stdin
al --profile self-host projects
```

Only commands backed by the routes your installation serves will work.

## HTTP API

Under **Connections → API keys**, create one key per agent or script, with an expiry and read or read/write access to specific projects. The key is shown once. Store it in your agent's secret store, never in Git or a prompt, and send it as `Authorization: Bearer <key>` to `https://YOUR_MCP_HOST/v1`. Keys can only use their projects; they can't manage other keys or connections.

Routes (all under `https://YOUR_MCP_HOST`):

| Route | Methods | |
|---|---|---|
| `/v1/projects` | GET | projects this key can use |
| `/v1/projects/{project}/files` | GET, POST | list or search; create a document |
| `/v1/projects/{project}/files/{file}` | GET, PUT | read; save a new revision (send `expected_revision`) |
| `/v1/projects/{project}/files/{file}/content` | GET | raw bytes or text of a revision |
| `/v1/projects/{project}/files/{file}/text` | GET | a long text document in revision-pinned chunks ([chunked reads](chunked-reads.md)) |
| `…/files/{file}/revisions`, `…/diff`, `…/revisions/{n}/restore` | GET, GET, POST | version history |
| `…/files/{file}/meta-versions`, `…/meta-versions/{n}/restore` | GET, POST | title, folder and tag history |
| `/v1/projects/{project}/folders` | GET, POST | the folder tree (`?parent=`, `?parent_id=`); create by `path` ([folders](folders.md)) |
| `…/files/{file}/records` | GET | data records (with App Connect enabled) |

Writes need an `Idempotency-Key` header. For request and response shapes, see the shipped `/v1` router in `src/index.js`. Look for `var R2 =` after the second `// src/api/v1.ts` marker. The standalone `src/api/v1.ts` file is an older snapshot. See `test/api-v1.test.mjs` for working examples. Don't log request headers.

## Review

The owner can require review for a document (or for new documents in a project). Then a save, restore or title/folder/tag change by your agent returns `status: "pending_review"` and a `proposal_id` instead of a new revision: readers keep seeing the approved version until a reviewer approves it. Saving again replaces your pending proposal. Use `list_proposals`, `read_proposal` and `withdraw_proposal` to follow it; `read_proposal` shows the reviewer's decision and note. Moving a required document to trash is refused (`review_required`).

Agents the owner allows to review (Connections → Review permission → **Can review**) also get `review_proposal` (approve, approve with edits, reject) and `review_revision` (mark a version reviewed in advisory mode). They can never review their own edits. To read only reviewed content, pass `reviewed: true` to `read_artifact` (or `?revision=reviewed` over `/v1`). Details: [Review](review-gating.md).

## Security and conflicts

After connecting a new agent, check that it can't see other projects, that a read-only connection can't write, and that it loses access as soon as you revoke it.

- **Links:** share an artifact's `web_url`, never a token or an upload URL. Uploaded HTML and SVG are never run on your library's origin.
- **Conflicts:** a save based on an old revision gets `409 revision_conflict`. Keep the unsaved text, re-read the current revision and merge.
- **Retries:** retrying a write with the same `Idempotency-Key` returns the original result instead of applying it twice. Use a new key for each new change.

### Refresh tokens

Save each new refresh token before continuing. Run one renewal at a time per connection, including across tabs and background jobs. A delayed duplicate can invalidate the pair that another process just saved.

- **MCP connections** use each refresh token once. If a successful response was lost, reconnect.
- **App Connect publishers** can recover a lost response once. Retry with the same client and previous token between 5 and 60 seconds after rotation, provided the replacement has never been claimed. An early duplicate may return HTTP 503. Honor `Retry-After` and check whether another process already saved the result. Recovery invalidates the unused replacement refresh token and records `oauth.refresh_grace`.
- **Replay** of a tracked token after its replacement was claimed, even if that renewal is still in progress, returns `invalid_grant` and signs the connection out. The audit action is `oauth.refresh_replay_revoked`. Reconnect MCP and grant **Can review** again if needed. For a publisher choose **Keep publishing to** the existing destination to keep its files and history.
- **Older tokens** outside the tracked rotation history, including tokens rotated by an older Worker, are rejected without changing the connection. An expired recovery window also rejects the unused previous token without signing the client out.

## Check which connection your agent is using

Ask the intended agent to call **`connection_info` with no arguments**. It is
read-only and available to read-only OAuth MCP connections and legacy grant
clients. The result identifies that request's authenticated connection, current
projects and effective `can_write` for each. Compare `connection.id` with
**Connections → Reader apps → Connection ID** (or **Agent tokens**). Names may
be identical; IDs distinguish connections. Registered app names are
self-reported labels, not evidence of which model or process is calling. If the
new tool is missing after an upgrade, refresh tool discovery in the client;
existing tools continue to work.

For API-key clients, send the existing bearer credential to
`GET https://<MCP_HOST>/v1/connection-info`. Match its safe ID in **Connections →
API keys**. It accepts no query parameters and returns `Cache-Control: no-store`.
Do not paste credentials or request headers into chat.

App Connect publishers use `GET https://<MCP_HOST>/v1/publisher/connection-info`
with their existing publisher token. Match its publisher ID under **Publishing
apps**. The response has an empty `projects` array and a `destination` with
`can_read_own_files` and `can_write_own_files`: this is not a general project
browser. If its app is disabled or its destination folder is unavailable,
`can_write_own_files` is false with a restriction explaining why; this metadata
check may still succeed even though a write would fail. Publisher credentials do not use the reader MCP tool or API-key route.
OAuth reader tokens and legacy grants retain their existing MCP transports;
this feature does not make them API keys.

A concrete wrong-connection example (synthetic): two cards both say “My agent”.
The agent reports `connection.id: oac_exampleA`, with only “Shared notes” and
`can_write: false`. The intended “Launch plan” project belongs to the other
card, `oac_exampleB`. Inspect the card matching `oac_exampleA`, then reconnect
from the intended client and explicitly choose the intended projects. Registration,
signing in, approving project access and making a request are separate steps.
No diagnostic changes permissions automatically.

Use **Copy safe summary** to compare a card's saved access with the agent's
result. The owner summary says “Saved access checked”; it does not prove a
remote client is connected. `checked_at` is the machine check time;
`last_activity_at` is existing request/authentication telemetry where recorded,
possibly throttled, and is never proof of a successful file operation. For API
keys it is the stored snapshot from before this request updates authentication
telemetry, so the first call can return null and later calls report previously
recorded activity.
Successful-operation history is **not measured**. A null activity time means
unavailable; publisher connection expiration is not recorded here (`expires_at:
null`), while OAuth/keys/grants report their connection/grant expiration rather
than the short-lived OAuth access-token expiration.

A successful diagnostic proves authentication and evaluated permissions for
that request. It does not read content, render documents, transfer bytes or test
writes. Editing still follows supported kinds, publisher ownership, quotas,
idempotency and expected revisions. Current authorization is checked on every
request; revocation or expiry can prevent diagnostics entirely. Check those
states in the owner UI. For 401/403, inspect authentication and project access;
for offline/network errors, check connectivity; for 5xx, retry after the server
recovers. None identifies an external client's state. Use the configured URLs
in Connections and the existing exact callback policy; do not broaden callbacks
or grants to troubleshoot a connection.
