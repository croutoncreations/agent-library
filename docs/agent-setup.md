# Connecting agents

Agents connect to your installation's MCP host (`MCP_HOST`). No account with any third-party service, SDK or gateway is required.

## MCP (preferred)

In your client's MCP or connector settings, add a remote server at `https://YOUR_MCP_HOST/mcp`. The client opens a sign-in page: sign in, pick which projects it may use, and choose read-only or edit for each (start with read-only). Give each agent its own connection, and disconnect it under **Connections** when you're done.

Any agent can connect: ChatGPT, Claude and Cursor, local clients with a `127.0.0.1`/`localhost` callback, and any hosted agent or gateway with an `https` callback. The sign-in page says how far it can vouch for the app (verified, known, on this computer, or not verified) and shows where access is sent; an app whose name claims to be a well-known app but returns somewhere else gets a strong warning. Listing your own gateway's callbacks in `OAUTH_EXTRA_REDIRECT_URIS` (or `extraRedirectUris` in `.self-host.json`) marks them as a known app; it is not required to connect.

Tell the agent:

> Use Agent Library for files I should read or edit across devices. Start by listing the projects your connection permits. Keep Markdown as Markdown. Read the current revision before editing, include the expected revision and a fresh idempotency key for each new mutation, and preserve my changes on a conflict. Return the library's human-facing file URL. If a project I mention is missing or read-only, give me the `manage_access_url` from the error or from `list_projects`, then retry when I say it's done.

Templates: use `list_templates`, inspect a pinned revision with `read_artifact`, then `create_from_template` with an explicit date when required. Fill the independent copy using `save_markdown`. Template definitions are maintained by the owner. See [Document templates](templates.md).

Tools: `list_projects`, `list_artifacts`, `read_artifact`, `read_file`, `create_markdown`, `save_markdown`, `upload_file`, `upload_begin`, `upload_finish`, `artifact_history`, `diff_revisions`, `restore_revision`, `update_metadata`, `restore_metadata`, `list_templates` and `create_from_template` (plus `read_records` with App Connect enabled). Read-only connections only see the read tools. Clients that can't do remote MCP with OAuth can use the HTTP API below.

### Rename, move or tag a document

With edit access, call `read_artifact` and use `artifact.meta_version` as `expected_meta_version` in `update_metadata`. Include the same `artifact_id`, the project ID when required, a fresh `idempotency_key` and a one-line `change_note`. Supply at least one field.

- `title` sets the library title. The body and its revision stay unchanged.
- `folder` takes a project-relative path such as `Work/Plans`. Missing folders are created. Use `""` to move to the project root. For files owned by connected apps, omit `folder` because the app controls the path.
- `tags` replaces the full list. Use `[]` to clear it.

Omitted fields keep their current values. Retry the same request with the same key after a network failure. On `metadata_conflict`, read again and reconcile before submitting a new edit. On an existing document requiring [review](review-gating.md), this replaces your previous pending proposal, including a pending body edit. Wait for that review first if you want both changes.

### Scopes

The MCP resource's metadata (`/.well-known/oauth-protected-resource/mcp`) and its `401` challenge list only `agentlib:read`, the scope a token needs to reach `/mcp`, so clients that follow RFC 9728 (such as the MCP SDK) ask for just that. They still get edit access when you choose **Edit** for a project: the consent page always approves `agentlib:read agentlib:write offline_access`, whatever scope the client asked for, and your per-project Read or Edit choice is what decides whether the agent can change anything. Because of this, a read-only connection can be given edit access later under **Connections** without reconnecting. The authorization server's metadata lists every scope it supports.

### Files and large text uploads

Connections see files (images, PDFs, videos and other uploads), not just documents:

- **List:** `list_artifacts` returns documents and files. Each item has `kind` (files are `binary`), `mime`, `size`, `revision` and `web_url`. Filter with `kind: "binary"` or `mime_prefix` (for example `image/`).
- **Read** (Read access): `read_file` (or `read_artifact` on a file) returns metadata and a `download_url`, for the current version or a given `revision`. PNG, JPEG, WebP and GIF images up to 1 MiB also come back inline as MCP `image` content, so the model can see them. `download_url` is also sent as a `resource_link`. It is a capability for that one version: a plain GET with no Authorization header, Range supported. It expires after 10 minutes and stops working as soon as the connection is revoked or loses the project. It is not a share link; give people `web_url`. Files are served with the same content type, `nosniff` and sandbox CSP as in the app, and HTML or SVG never runs on the app origin.
- **Upload (Edit access):** Use `upload_begin` for text documents or binary files. For a new item pass `title`; for a new version pass `artifact_id` and the revision you read as `expected_revision`. Pass canonical `mime`, exact raw byte `size`, lowercase `sha256` and `change_note`. Text types are `text/markdown`, `text/html`, `application/json` and `text/csv`, up to 10 MiB of UTF-8. JSON/CSV require App Connect; choose measurements validation with `schema: "agentlib.measurements/1"` when creating the document. Saves retain its schema. New text documents accept the same title and folder metadata as ordinary create; tags start empty and use the metadata API. Binary files retain their plan file limit. Then HTTP PUT the raw bytes to the returned `put_url` and call `upload_finish`. OAuth's upload link needs no Authorization header and expires with the reservation (15 minutes by default); it is not a share link. Validation happens at finish. Short or long PUT bodies can be retried in full; a digest mismatch or document-validation failure ends the upload, so corrected content needs a new begin and key. A revision conflict requires keeping your local text, reading the current version and merging. Reuse each step's idempotency key only for that same request. Each identity can have one active upload; project/workspace limits still apply. This requires a client that can perform HTTP PUT; the tool cannot read local files.

  Legacy grant clients resolve the relative `put_url` against their MCP server and PUT with the same bearer credential. App-session callers use their session and CSRF token. Document-only OAuth connections do not get upload tools until the owner reconnects with file access. `upload_file` remains binary-only, up to 2 MiB decoded; it is not a large-text fallback.
- **Upload in one call** (Edit access): `upload_file` takes the bytes as `content_base64` (up to 2 MiB decoded) with the same `title` or `artifact_id` + `expected_revision`, `mime` and `change_note`. It runs the same begin/PUT/finish steps on the server, so checks, quotas, history and retries are identical. It is meant for hosted agents that can't make HTTP requests; MCP request bodies for connections with files may be up to 3 MiB for this.
- **Rate limits:** each connection gets 60 changes and 240 reads per minute by default (`RATE_WRITES_PER_MIN`, `RATE_READS_PER_MIN`, times the workspace plan's `rate_multiplier`; see [Limits](limits.md#rate-limits)). Going over returns a tool error the agent can read: code `rate_limited`, `retry_after_seconds`, `limit_per_minute`, and a message saying to wait and retry the same call.

Connections approved before files were offered (including a consent page opened before the upgrade and submitted after it) keep documents only, as their consent page said: files are absent for every tool, including history, diff and restore. Settings → Connections marks them **Documents only**. Reconnect the app to include files.

## Command-line client

The native [Agent Library CLI](https://github.com/croutoncreations/agent-library-cli) supports browser/device-code login and existing API keys, file transfers, history, metadata and review. See [CLI authentication](cli-auth.md) for the device authorization contract. API keys remain agent connections: project access, review gates and the no-self-review rule apply.

## Agents without MCP

Some agents can't add an MCP server but can browse the web or make web requests from their own computer (computer-use assistants, for example). They connect themselves, and you approve them:

1. Tell the agent: "Connect to Agent Library at `https://YOUR_MCP_HOST/agent-connect`." A browsing agent fills in the plain form there (its name, and optionally your account email). An agent that makes web requests can call `POST https://YOUR_MCP_HOST/v1/agent-connect` with `{"name": "…", "email": "…"}` instead.
2. The agent gets its own API key at once, shown once, plus a short code and an approval link. The key does nothing yet.
3. The agent sends you the link and the code. You sign in, check that the code matches, and choose the projects and Read or Read & edit for each, just as for the CLI. With no projects yet, you can create one on that page. The link works for 30 minutes.
4. The agent checks `GET /v1/agent-connect/status` with its key as a bearer token (or the form at `/agent-connect/status`), then uses the [HTTP API](#http-api).

Create a document with `POST /v1/projects/{project_id}/files` and a JSON body such as `{"title": "Notes", "body": "# Notes", "change_note": "First draft"}`; a create that sends the text under another field name is refused.

The key is listed under **Connections → API keys** with the agent's name, where you can change its projects or revoke it. The name comes from the agent and isn't verified. If you give an email, only that account can approve. The server stores only the key's hash. The key is never put in a URL, and the forms work without JavaScript.

## HTTP API

Under **Connections → API keys**, create one key per agent or script, with an expiry and read or read/write access to specific projects. The key is shown once. Store it in your agent's secret store, never in Git or a prompt, and send it as `Authorization: Bearer <key>` to `https://YOUR_MCP_HOST/v1`. Keys can only use their projects; they can't manage other keys or connections.

Routes (all under `https://YOUR_MCP_HOST`):

| Route | Methods | |
|---|---|---|
| `/v1/projects` | GET | projects this key can use |
| `/v1/projects/{project}/files` | GET, POST | list or search; create a document |
| `/v1/projects/{project}/files/{file}` | GET, PUT, PATCH | read; update metadata/trash with `expected_meta_version` (untrash is human-only); save a new revision (send `expected_revision`) |
| `/v1/projects/{project}/files/{file}/content` | GET | raw bytes or text of a revision |
| `/v1/projects/{project}/files/{file}/text` | GET | a long text document in revision-pinned chunks ([chunked reads](chunked-reads.md)) |
| `…/files/{file}/revisions`, `…/diff`, `…/revisions/{n}/restore` | GET, GET, POST | version history |
| `…/files/{file}/meta-versions`, `…/meta-versions/{n}/restore` | GET, POST | title, folder and tag history |
| `/v1/projects/{project}/folders`, `…/files/{file}/records` | GET (+POST folders) | folders and data records (with App Connect enabled) |
| `/v1/projects/{project}/uploads` | POST | start a text or binary upload (text up to 10 MiB; binary plan limit) |
| `/v1/projects/{project}/uploads/{upload}/content` | PUT | the raw bytes, with the same API key |
| `/v1/projects/{project}/uploads/{upload}/finish` | POST | validate and publish one version |
| `/v1/favorites`, `/v1/favorites/{project}/{file}` | GET; PUT, DELETE | the key creator's [favorites](#favorites) in the key's projects |

An upload sends a document as raw bytes rather than inside JSON, so escaping can't push a valid document over the request limit. Begin takes `mime`, exact `size`, lowercase `sha256`, and either `title` (new document) or `artifact_id` + `expected_revision` (new version), and returns a relative `put_url`. API keys can upload binary files using the same flow; binaries follow the plan file limit and signature validation.

Writes need an `Idempotency-Key` header, except the upload PUT of raw bytes (begin and finish need one). Request and response shapes are in `packages/core/src/api/v1.js`, and `test/api-v1.test.mjs` has working examples. Don't log request headers.

### Favorites

Favorites belong to the person who created the key and are the same favorites they see on Home in any browser. `GET /v1/favorites` lists those in the key's projects that the key can read right now, newest favorited first: `{"favorites":[{project_id, project_title, artifact_id, title, kind, mime, revision, updated_at, favorited_at, web_url, preview_url?}]}`. `PUT /v1/favorites/{project}/{file}` adds one and returns it (adding it again keeps the first `favorited_at`). `DELETE` removes one and answers `204`, also when it wasn't a favorite. Both are idempotent, so they don't need (or read) an `Idempotency-Key`. Read access is enough, because favorites are personal. A document the key can't read answers the same `404 not_found` as an unknown one. A person keeps at most 500 favorites (`409 favorites_limit`). Favorites are not audited. Older servers answer `404` for `/v1/favorites` itself; clients can keep favorites locally until the server has them.

## Security and conflicts

After connecting a new agent, check that it can't see other projects, that a read-only connection can't write, and that it loses access as soon as you revoke it.

- **Links:** share an artifact's `web_url`, never a token or an upload URL. Uploaded HTML and SVG are never run on your library's origin.
- **Conflicts:** a save based on an old revision gets `409 revision_conflict`. Keep the unsaved text, re-read the current revision and merge.
- **Retries:** retrying a write with the same `Idempotency-Key` returns the original result instead of applying it twice. Use a new key for each new change.

## Check which connection your agent is using

Ask the intended agent to call **`connection_info` with no arguments**. It is
read-only and available to read-only OAuth MCP connections and legacy grant
clients. The result identifies that request's authenticated connection, current
projects and effective `can_write` for each. Compare `connection.id` with
**Connections → Reader apps → Connection ID** (or **Agent tokens**). Names may
be identical; IDs distinguish connections. The name you gave the connection
(its app-reported name until you rename it) is shown; app-reported names are
self-reported labels, not evidence of which model or process is calling. A
connection may have no projects yet (`projects: []`): share some under
**Connections → Reader apps → Edit projects**; the agent doesn't reconnect. If the
new tool is missing after an upgrade, refresh tool discovery in the client;
existing tools continue to work.

For API-key clients, send the existing bearer credential to
`GET https://<MCP_HOST>/v1/connection-info`. Match its safe ID in **Connections →
API keys**. It accepts no query parameters and returns `Cache-Control: no-store`.
Do not paste credentials or request headers into chat.

App Connect publishers use `GET https://<MCP_HOST>/v1/app/connection-info`
with their existing publisher token. Match its publisher ID under **Publishing
apps**. The response has an empty `projects` array and a `destination` with
`can_read_own_files` and `can_write_own_files`: this is not a general project
browser. If its destination folder is unavailable, `can_write_own_files` is
false with a restriction explaining why; this metadata check may still succeed
even though a write would fail. If the owner has disabled the app, this route
answers `401` like every other publisher route. Publisher credentials do not use the reader MCP tool or API-key route.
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
in Connections; do not broaden grants to troubleshoot a connection.
