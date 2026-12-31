# Architecture

## Pieces

One Cloudflare Worker (`packages/core/src/index.js`) answers on two hostnames:

- **`APP_HOST` (owner).** The browser UI (an installable PWA), `/api/*` for the UI, and authenticated content and preview routes. The whole host sits behind a Cloudflare Access self-hosted application. The Worker verifies the Access JWT (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`) on every request and requires the verified email to be `OWNER_EMAIL`. It then issues an HttpOnly app session with CSRF protection.
- **`MCP_HOST` (agents and apps).** It serves:
  - OAuth 2.1 (`@cloudflare/workers-oauth-provider`), with protected-resource and authorization-server metadata, dynamic client registration, PKCE S256 and refresh tokens;
  - the Streamable HTTP MCP endpoint `/mcp`;
  - the HTTP API `/v1`, used with API keys, OAuth tokens and App Connect publisher tokens.

  Consent sign-in goes through an Access for SaaS OIDC application (`ACCESS_OIDC_*`), so only the owner can approve a connection.

- **`CONTENT_HOST` (optional; user content).** See [User-content host](#user-content-host).

Storage:

| Binding | Holds |
|---|---|
| D1 `DB` | projects, folders, artifacts, revisions and comments (object keys for new bodies; older bodies may remain inline), principals, grants, API credentials, OAuth connections, publishers, uploads, idempotency records, audit log |
| R2 `BLOBS` (private) | immutable text and binary versions and comment bodies (keys derived from project/artifact/version or comment IDs; never a mutable "latest" key) |
| KV `OAUTH_KV` | OAuth provider state (clients, grants, tokens), consent context |

A `*/15` cron cleans up expired uploads and their staging objects (bounded and idempotent).

## Identities and access

- **Owner:** the one human. Only the owner manages projects, grants, API keys, connected apps and App Connect registrations.
- **Agents**, which connect in one of three ways:
  - **OAuth MCP connection.** For example ChatGPT, Claude or Cursor adding `https://MCP_HOST/mcp`. The owner names the connection and may pick projects and read/write access on the consent page, or pick none and share projects later. The connection lasts until it is disconnected (access tokens are 15 minutes; refresh slides). See [Agent access](#agent-access).
  - **API key** (`alk_…`). Expiring, per-project read or read/write, for scripts and REST clients.
  - **Legacy grant token.** A project-scoped bearer token for `/mcp`.
- **Publishers (App Connect):** apps the owner registers. A publisher can create files and read or update only the files it created, inside one owner-chosen project and folder: file by file by path (App Files, `/v1/app/files`). Every App Files request re-checks the publisher's authorization and is fenced in the same D1 statement that writes; request bodies are at most 1 MiB and are refused from `Content-Length` before they are read. See [app-connect.md](app-connect.md).

Every request re-checks the current grant and project scope. Nothing caches authorization in a way that would delay revocation. API, MCP and App Connect call the same service layer. Every request is authenticated, checked against its grant and project, validated, applied as a revision-guarded mutation and audited.

### Agent callbacks

Agent Library is meant for every agent, including ones that don't exist yet, so any agent may register (dynamic client registration or a client ID metadata document) and connect. A redirect URI must be:
- loopback (`http://127.0.0.1` or `http://localhost`, any port) for local clients; or
- a canonical `https` URL on a public DNS name: no IP literals, special-use names (`.localhost`, `.local`, `.internal`, `.onion`, `.test`, `.example`, …), user/password, port 0, fragment, OAuth response parameters in the query (`code`, `state`, `error`, …), or anything a URL parser would rewrite (the parsed URL must equal the string), at most 512 characters.

Plain `http` to anything else and custom schemes on their own are refused. At authorization the redirect URI must exactly match one the client registered (the client ID metadata document's list for CIMD clients).

Because registration is open, the consent page decides how far it can vouch for the app (`cxTrust` in `oauth/server.js`) and says so before anyone signs in:
- **Verified** (green): the client ID is a metadata document on the same host the callback returns to (e.g. claude.ai, an Agent Shed gateway).
- **Known app** (green): a built-in callback (`HOSTED_CALLBACKS`: ChatGPT, Claude, Cursor) or one the operator listed in `OAUTH_EXTRA_REDIRECT_URIS`.
- **On this computer**: a loopback callback (warning to continue only if you started it).
- **Not verified** (amber): any other https callback; the warning names the host access goes to.
- **Impersonation** (red): the app's self-reported name, its callback host or its metadata-document host claims a watched brand (`WATCHED_APPS`: Claude/Anthropic, ChatGPT/OpenAI/Codex, Cursor, Grok/xAI, Google/Gemini, GitHub/Copilot, Microsoft/Copilot, Perplexity, Mistral, Agent Library), and the callback is neither on one of those brands' own hosts (exact hosts; user-content hosts such as `script.google.com` don't count) nor a known callback. Before matching, invisible format characters are removed and look-alikes folded (accents, Cyrillic/Greek homoglyphs, digits and symbols for letters, `i`/`l`/`1`/`|`, camel case, letters spelled out with spaces); short words (`bard`, `codex`, `grok`, `xai`, `cursor`) match only as whole words. The warning page says it may not be that app and where access would go, and offers only Cancel (primary) and "I understand the risk, continue anyway". That is a server step: the consent is marked gated in KV (`cxrisk:<handle hash>`, 15 minutes), the sign-in step is refused until the person posts `step=risk`, and only then are the sign-in options shown (the warning stays, and is shown again on the project page). Both the warning and the choice to continue are logged (`oauth_impersonation_warning`). Self-hosted agents (OpenClaw, Hermes, …) have no fixed domain and are not watched.

The page shows the app's name with invisible characters removed and the return host with its port, never cut off. An authorization error is redirected back only to a known or loopback callback; for any other callback it is shown on the page, so `/authorize` can't bounce a visitor to an arbitrary site without a click. Nothing is shared by default either way: no project is pre-selected, the full return address is shown, and every connection can be renamed, re-scoped or disconnected in Connections.

### Agent access

An OAuth-connected agent is managed in the app after it connects; it never has to reconnect. **Connections → Reader apps** (`#/settings/apps`) shows each connection's name, redirect host and projects, with separate actions to edit its projects, rename it and disconnect it:

- **Edit projects** adds or removes projects and sets each to Read or Read & edit (`PUT /api/connections/{id}/projects`, `{ projects: [{ project_id, access: "read" | "read_write" }] }`). The list may be empty: a connection with no projects is connected, not revoked (the agent's `list_projects` returns `[]` with a note that the owner hasn't shared anything yet, and project tools answer not-found). It is human-only, allowed for the connection's creator across any workspace they belong to, or for a workspace admin limited to workspaces they administer that the connection already touches (never revealing or altering the creator's other workspaces). Both the editor and the creator (whose role the agent acts with) must reach each project, edit access needs a member role, at most 50 projects total, entering a new workspace checks that workspace's connected-agents limit, and it is one D1 batch whose statements repeat the guards. Each add, change and removal is audited (`oauth.scope`, per project). It takes effect on the agent's next request, because authorization reads `oauth_connection_projects` on every request. `oauth_connections.can_write` follows the projects (on if any project has edit access).
- **Access link.** When an agent can't use a project, or can only read it, the tool error carries `manage_access_url` (`https://APP_HOST/connections/<connection>?project=<project>`) and `next_action`; `list_projects` and `connection_info` return the link without a project. It opens that connection's **Edit projects** with the project first. The link grants nothing and nothing is preselected: a person who manages the connection signs in, chooses and saves, and the agent retries the same call. The project is repeated exactly as the agent sent it and never resolved, so the error and link are the same for hidden, foreign and nonexistent projects. The service worker leaves `/connections/…` to the network, so a sign-in in front of the app sees the whole address.
- **Share a new project.** Creating a project in the browser offers to share it with your active connected apps and any teammates' apps already connected to that workspace (`PATCH /api/connections/{id}/projects`, `{ add: [{ project_id, access }] }`). It follows the same rules as `PUT` but only adds: projects not named are untouched, and higher access is never lowered.
- **Rename** (`PATCH /api/connections/{id}`, `{ label }`) sets the owner's name (`oauth_connections.label`, 1–80 characters, trimmed, no control characters; audited `oauth.rename`). The name shown everywhere is `COALESCE(label, client_name)`: connection lists, `connection_info`, the version provenance of new writes (`via_label`, `oauth:<name>`) and the review queue. History is not rewritten. `client_name` is what the app reported about itself and is shown as "App reports itself as …" next to the redirect host and full redirect URL. Only the creator (or an admin whose workspaces cover the connection exclusively) can rename it.
- **Disconnect / Remove access** (`POST /api/connections/{id}/revoke`) ends the connection entirely for its creator (or an exclusive workspace admin). For a non-creator admin on a multi-workspace connection, it removes only the projects in workspaces they administer without revoking the creator's other workspaces.

On the consent page the name field is required and prefilled with the app's own name, the full redirect URL is shown, and no project is required. A connection may cover projects from multiple workspaces; each workspace counts it once toward its connected-agents limit while it covers at least one live project there (or its home workspace when it has no live projects). The token is always issued with `agentlib:read`, `agentlib:write` and `offline_access`; the connection's `can_write` and each project's `can_write` are the gate, so a read-only connection can be granted edit access later. (A connection made read-only *before* this release holds a token without the write scope; granting it edit access takes effect only after the app reconnects, because the token's scope is fixed when it is issued.) Purging a deleted project no longer revokes a connection that is left with no projects. `oauth_connections.project_id` is legacy (the first project, or NULL; migration `0034`).

## Artifacts and versions

Artifact kinds are `markdown`, `html` (never executed on the app origin: sanitized with `script-src 'none'` by default, or streamed verbatim inside a cookie-less per-project origin when `CONTENT_WILDCARD_DOMAIN` is configured), `json`, `csv` and `binary` (PNG, JPEG, WebP, GIF, PDF, MP4 and WebM, signature-checked). Every save appends an immutable version. A save must name the expected revision, and on conflict the client keeps the unsaved draft. Mutations carry idempotency keys, so a retried request replays the stored result. Version history records who saved each version (browser, OAuth client, API key or publisher), which client it came through, and an optional change note. Restoring an old version appends a copy of it. See [version-history.md](version-history.md).

Unsaved text in the browser editor (Markdown and HTML documents) is kept in that browser's local storage as you type,
when a save fails, on a conflict and when you leave the page, under the signed-in person, project and document. When
you open the document again, a draft based on the current version is put back into the editor and saved; a draft
based on an older version opens in the conflict view next to the latest text. If your session ends, the draft stays
and is offered again after you sign in as the same person. Signing out removes all drafts from that browser, and
another person signing in removes yours. Drafts are not recovered on another device or browser, and a draft that no
longer fits in the browser's storage for this site is not kept, without a warning; the last draft that fitted stays
instead. JSON and CSV files have no editor and no drafts.

Binary uploads go through `upload_begin`, then an authenticated PUT of the bytes, then `upload_finish`. PUT streams once to its fixed immutable key; finish verifies size, SHA-256 and the file signature without moving or rewriting the object. Published upload objects cannot be overwritten through the upload endpoints. The app API, `/v1` and both MCP transports (`upload_begin`) also accept text uploads: finish validates UTF-8 and publishes through the ordinary text writer. OAuth (MCP) connections use the same flow; their `put_url` and file `download_url` are short-lived single-purpose links on the MCP host (`/files/u/…`, `/files/d/…`, stored hashed in `transfer_links`, migration `0013`), re-authorized against the live connection on every request. See [upload-finalization.md](upload-finalization.md).

New Markdown, HTML, JSON and CSV versions live in immutable R2 objects at `text/{project}/{artifact}/{revision}`;
D1 keeps `revisions.body = NULL` and `body_key` names the object. Versions written before text moved to R2 stay
inline in D1 and are read where they are: all JavaScript version reads go through `getText` or `getTextRange`
(`packages/core/src/content-store.js`), which fall back to the inline body. New comments are stored the same way at
`text/{project}/{artifact}/{comment}` (`comments.body = ''`). Only older versions and comments may still hold inline bodies.

Text writes record a `content_writes` intent before the object is written, and the publication batch clears it. Every
text publication batch first asserts that each of its intents still exists and is at most ten minutes old; otherwise
the whole batch rolls back with a retryable `503 text_write_expired`. The cron sweeps intents older than one hour,
deleting their unreferenced R2 objects before the rows; the sweep never deletes an object that a version or comment
refers to. Restore keeps revision ids but adds a random attempt segment to each text key, so a retry never overwrites
another attempt's objects.

Every artifact has a stable owner URL: `https://APP_HOST/p/<project>/a/<artifact>` (add `?v=N` for a specific version). MCP and API responses include it, so agents can hand links to people or to each other.

## User-content host

Server rendering has [separate limits](limits.md#documents--files): larger Markdown previews show the first 256 KiB, cut back to a nearby line break; HTML pages over 1 MiB are not rendered in the app or through view links (including existing links). A cut-off preview is still useful but a cut-off page is not, and the Markdown renderer costs more memory per byte. Editing, download, history and agent reads still work up to 10 MiB.

Uploaded HTML documents and PDFs are written by agents and other people, so they are never run on the app's origin.
Without `CONTENT_HOST`, HTML pages are sanitized and shown in a sandboxed frame with `script-src 'none'` on the app
host, and PDFs open there as sandboxed attachments. With `CONTENT_HOST` set to a hostname on a **different registrable
domain** (for example `usercontent.example.net`, the googleusercontent.com pattern), a person's browser gets them from
that site instead, so a browser bug in rendering them can't reach the app's cookies, storage or same-site requests:

- When the app's preview frame (or a tab opening a PDF with `?open=1`) navigates to `/render` or `/content`, the app
  host checks access as usual and answers `302` to `https://CONTENT_HOST/c/<link>`. The link (`view_links`, migration
  0026) names one revision of one document, the session that asked for it and its person; only its SHA-256 is stored.
  It lasts 5 minutes for a page (the frame asks for a new one each time it opens) and 30 minutes for a PDF tab (the
  viewer's range requests reuse it).
- Every request to the content host re-checks that the session hasn't been signed out or expired and that its person
  can still read the project (removed members, deleted projects and suspended-workspace rules apply at once), with the
  same rate limits. Images and videos the page shows are served through the same link (`/c/<link>/m/<file>`): only
  files that revision references, from that project.
- **Limits.** A link works for whoever holds it until it expires, like a signed URL: a PDF tab's address copied to
  someone else gives them that one PDF, as its creator, for the rest of the 30 minutes. The sign-in provider's own
  check (self-host: the Access JWT) runs when the link is issued, not on the content host, which never sees that
  provider's cookies; signing out of the app in that browser ends the link at once.
- The content host has no app: no sign-in, API, MCP or cookies; anything else is `404`. Rendered pages keep the strict
  CSP and sandbox and may be framed only by `APP_HOST` (`frame-ancestors`).
- `fetch()` callers (the offline copy reads the rendered page with `Sec-Fetch-Dest: empty`), agents and browsers that
  don't send `Sec-Fetch-Dest` get the app-host response as before. Downloads (`?download=1`) and images stay on the
  app host.

To turn it on: add the hostname to the Worker's routes (a custom domain on its own zone; **not** behind Cloudflare
Access, since the frame can't carry an Access sign-in) and set `CONTENT_HOST`. It is ignored if it equals `APP_HOST`
or `MCP_HOST`, and needs `APP_HOST` set (pages may only be framed by it). Rolling back to a Worker without it serves
everything from the app host again.

### Per-project isolated subdomains (`CONTENT_WILDCARD_DOMAIN`) and direct links (`/open`)

Setting `CONTENT_WILDCARD_DOMAIN` (a separate registrable domain from `APP_HOST` and `MCP_HOST`, routed with a wildcard
route such as `*.usercontent-domain.example/*`) gives each project its own cookie-less origin
`p-<24-hex>.<CONTENT_WILDCARD_DOMAIN>` (a 1-level wildcard covered by standard TLS certificates, without exposing the
project ID in DNS). In that mode:

- HTML documents stream verbatim from R2 up to the full 10 MiB text limit (no 1 MiB server-sanitizer cap), preserving
  inline `<script>`, `<svg>` and `data:` media within a strict CSP (`default-src`/`script-src`/`style-src`/`img-src`/
  `media-src`/`font-src`/`connect-src` restricted to `'self' data: blob:`, `worker-src 'none'`, `form-action 'none'`,
  `object-src 'none'`, `base-uri 'self'`, `frame-ancestors <APP_HOST>`), `Cross-Origin-Resource-Policy: same-origin`
  and `X-Content-Type-Options: nosniff`. In the app Preview tab, the iframe grants only `allow-scripts allow-same-origin`
  (no `allow-popups`, `allow-top-navigation`, or `allow-forms`) and only after fetching the verified cross-origin URL.
- View links include the artifact's folder path (`/c/<token>/<folder>/<filename>`), so relative links (`./chart.png`,
  `assets/hero.png`, `other.html`, `fetch('./data.json')`, and same-folder `art_...` embeds) resolve natively against
  non-trashed published HTML, binary, JSON and CSV artifacts inside the entry document's folder subtree (preventing a
  folder-scoped publisher from climbing above its folder or reading Markdown notes). Each link is strictly bound to its
  project's exact subdomain and never reaches another project.
- Stable direct-open links (`https://APP_HOST/<workspace>/<project>/a/<artifact>/open`, returned as `open_url` for HTML
  and binary assets in MCP and `/v1`) authenticate on `APP_HOST` and redirect straight to the rendered asset on the
  user-content origin (HTML `/open` tokens expire in 10 minutes; single-file tokens expire in 30 minutes and are
  confined strictly to that one file). Because a top-level `/open` tab runs author-provided HTML/JS on the isolated
  origin, it carries the standard browser navigation trade-off while keeping app cookies, other projects, and parent
  folders isolated, and revoking immediately on sign-out or membership removal.

## How the Worker is built

The Worker is ordinary ES modules in two packages. `packages/core/src/` holds everything that decides who can see what (service layer, authorization, workspaces, MCP, OAuth, App Connect, UI, migrations). `packages/self-host/src/` is the thin self-hosted entry: `createWorker({ identity: accessIdentity })`, with Cloudflare Access as the sign-in provider. That entry is what gets built. `npm run build` bundles them with the pinned esbuild into one module, `dist/worker/index.js`, which the deploy pipeline and the self-host setup upload unchanged (`no_bundle`). `npm run dev` and the test servers build first and run that same file under `wrangler dev` (`wrangler.local.toml` sets `no_bundle`). Nothing generated is committed.

- `packages/core/src/web/*.txt` are the browser assets (UI shell, styles, app script, Home loader, prebuilt CodeMirror editor). They are imported as text and served verbatim; `app.js.txt` has four build-free placeholders filled in `packages/core/src/ui.js`. The diagram renderer (`/diagram.<hash>.js`, [diagrams.md](diagrams.md)) is the pinned Mermaid bundle from `node_modules` plus `web/diagram-worker.js.txt`; it runs only as a Web Worker in the browser and its SVG is shown as an image, so the app CSP is unchanged.
- `packages/core/src/service.js` is the shared service layer used by the browser API, `/v1`, MCP and App Connect. Focused modules split from it: `search/`, `changes/`, `reads/`, `history/`, `templates/`.
- `packages/core/src/content-store.js` is the only module that touches R2 (`BLOBS`). Stored data relies on Cloudflare's at-rest encryption for D1 and R2; Agent Library adds no encryption of its own.
- `packages/core/src/oauth/` is the OAuth server, consent pages and MCP-over-OAuth; `packages/core/src/api/` holds `/v1`, API keys, app clients and the publisher API.

`npm run check:bundle` builds twice in fresh directories and fails if the outputs differ, if the bundle imports anything but `cloudflare:workers`, or if an installation-specific value appears. The editor bundle's provenance is checked separately (`npm run check:editor`).

The modules were recovered mechanically from the previous byte-pinned bundle (Phase 0 of the hosted plan). The existing test suite passed on the old bundle and passes on this build; test servers run the built `dist/worker/index.js` itself (`wrangler.local.toml` uses `no_bundle`).

### Packages and adapters

`createWorker(adapters)` (`packages/core/src/index.js`) returns the Worker's `fetch`/`scheduled` handlers with the installation's adapters attached to `env` (`packages/core/src/adapters.js`). Every adapter is optional; the defaults are below.

| Adapter | Self-host | Hosted (private repo) | Default |
|---|---|---|---|
| `identity`: `login`, `session`, `bearer`, `multiUser`, `upstream`, `browserSignIn`, `createAccounts`, `linkSoleOwner`, `linkVerifiedEmail` | Cloudflare Access (`packages/self-host/src/access-identity.js`): one owner, single-user; or any OpenID Connect provider when `OIDC_ISSUER` is set (`packages/core/src/identity/oidc-identity.js`) | Supabase PKCE sign-in, and Google directly through core's OIDC client (private repo; decision D15 A); opts in to `linkVerifiedEmail` | No provider: local dev sign-in only, multi-user |
| `entitlements.check(env, op, info)` | Unlimited | Plan limits (throws 402) | Unlimited |
| `entitlements.limits(env, {workspaceId} \| {principalId})` | None | `planEntitlements` (`PLAN_LIMITS`; [limits.md](limits.md)) | None |
| `lifecycle`: `workspaceCreated`, `workspaceDeleted`, `inviteCreated`, `accountCreated`, `cron` | None | Billing customer, invitation email, new sign-up notification, onboarding emails ([onboarding.md](onboarding.md#onboarding-emails-installation-hook)) | None |
| `routes`: `{ method?, path, handler }` | None | Billing, sign-up, legal pages | None |
| `mailer.send` | Logs only | Not used (invitation email is sent by `lifecycle.inviteCreated`, SendGrid) | Logs only |

Not yet adapters (deferred from the plan's interface list): an external `AuditSink`/metrics (phase 5; audits stay in D1), UI slots such as settings tabs (phase 3/4, with the hosted billing UI) and a `workspaceSuspended` hook (core has no suspend operation yet). Core doesn't call `mailer` yet; hosted mail is sent from lifecycle hooks. The plan's `createWorker(config, adapters)` became `createWorker(adapters)`: configuration stays in Worker vars.

Sign-in by redirect (`packages/core/src/identity/`): `GET|POST /auth/signin` starts it (PKCE S256, nonce, state; the transaction is bound to the browser by an HttpOnly cookie and kept in KV for 10 minutes, single use), `GET /auth/callback` finishes it (the same return URL loaded again within 10 minutes, for example by an installed app that captured it, goes back to that sign-in's destination without signing anyone in: KV `signin-done:<sha256(state)>` holds only that hash route; recovery links keep none), and `GET /auth/methods` tells the browser app which sign-in screen to show. `identity/accounts.js` maps a verified identity to a person for both browser sign-in and the agent consent sign-in: an existing link, the sole owner (only for owner-only upstreams such as Access for SaaS), or a new account with a personal workspace when the adapter allows sign-up (verified email; `SIGNUP_ALLOWLIST`; invited emails always). Provider claims never grant access. Starting a sign-in is rate limited per IP (`RATE_SIGNIN_PER_MIN`, default 20) and email links also per IP (`RATE_SIGNIN_EMAIL_PER_MIN`, default 5) and per address (`RATE_SIGNIN_EMAIL_PER_ADDRESS_PER_MIN`, default 2), each times `OAUTH_RATE_MULTIPLIER`. Email-link providers create a provider-side user only for addresses that could create an account. Optional human check on email links: set `TURNSTILE_SITE_KEY` (var) and `TURNSTILE_SECRET_KEY` (secret) and every email-link request, on the app and on the consent page, needs a token Cloudflare's siteverify accepts, checked before anything is counted, stored or sent (a site key without its secret refuses rather than skipping the check). `SIGNIN_HUMAN_CHECK_EXEMPT` lists up to 5 exact, lowercase addresses (the operator's own automated test accounts) that skip it. Only those addresses ever receive the link, and the rate limits still apply. A malformed list exempts nobody. Because the page can't know which addresses are exempt, the email button stays enabled and the server answers "Complete the human check" without a token. Only then do the app shell and the consent page allow `https://challenges.cloudflare.com` in `script-src`/`frame-src`. Provider buttons don't need it. Signing out (`POST /api/logout`) revokes only that browser's session; the person's other devices stay signed in. Setting a new password from a recovery link ends every other session of that person. On https the session cookie is `__Host-al_session` (no sibling subdomain can set or overwrite it); the plain `al_session` is still read for sessions issued before this, and is the name on http (local dev).

#### Confirming an address

Upstreams that confirm email addresses through core (one-tab sign-up's `passwordSignUpConfirm` and `passwordSignUpVerify`, and `finishTokenHash` for email links that come back with a token hash) replace any earlier password once the address is confirmed, because an unconfirmed user may carry a password someone else chose. If that replacement fails they throw `HttpError` with code `password_not_set`, and core then holds password sign-in for the address with no expiry, until a reset or a later replacement succeeds (`identity/password.js`). Which address is held comes from the error's `confirmedEmail`, and the adapter is responsible for it:

- **What to set:** the address from the upstream's own verified answer for that request (hosted: the `/verify` response's `user.email`), never a value from the URL or the form.
- **When to set it:** whenever a token can confirm an address other than the one the sign-in was asked for. Use `null` when a token was verified but the address can't be named; core then holds nothing.
- **Leaving it undefined:** core then holds the address the sign-in was asked for. That is safe only when a token can never confirm another address.

Core never shows `confirmedEmail` and never puts it in a response. It is a property of its own because `HttpError`'s `extra` is included in error responses.

The wiring fails closed: core code throws if `env` didn't come through `createWorker()`, and a build with no sign-in provider refuses requests where `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` is set. An enabled identity provider must return the current identity on every cookie request; `null` is refused.

Rules: adapters never decide access to content (that stays in core's SQL gates). Extra routes are tried only after every core route missed, so they can't shadow one; under `/api/` they run after authentication, CSRF and rate limiting, get the authenticated `ctx`, and refuse agent credentials unless the route sets `agents: true`. Routes outside `/api/` get no authentication or CSRF check (only the cross-origin check), so a route that reads the session cookie must check CSRF itself. Core forces its framing, sniffing and referrer protection onto every adapter response; RegExp paths can't use the `g` or `y` flag. Entitlement checks run before anything is written. Lifecycle hooks run after the change is committed; a failing or slow hook (cut off after 5 s) is logged by error name only, without undoing the change. Hook arguments can include an invitation's one-time link, so hooks must not log them. Entitlement checks are not atomic with the write; count-based plan limits that must hold under concurrency belong inside the statement (phase 4). `MULTI_USER=1`/`0` still overrides the identity adapter's single/multi-user answer.

## Configuration

Nothing installation-specific is compiled in. Each installation sets these Worker vars:
- `APP_HOST` and `MCP_HOST`;
- `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `OWNER_EMAIL`;
- `ACCESS_OIDC_ISSUER` and `ACCESS_OIDC_CLIENT_ID` (with the `ACCESS_OIDC_CLIENT_SECRET` Worker secret);
- `APP_CONNECT_ENABLED`;
- optionally, `OAUTH_EXTRA_REDIRECT_URIS`, `CONTENT_HOST` and `OPENAI_APPS_CHALLENGE` (the ChatGPT plugin directory's domain-verification token, served as plain text at `/.well-known/openai-apps-challenge` on the MCP host; unset means 404).

MCP tool annotations (both MCP endpoints) follow the Claude and ChatGPT directory rules: every tool sets `readOnlyHint`, `destructiveHint` and `openWorldHint` explicitly, and the OAuth tools have a `title`. Reads are read-only. Additive writes (a new document, folder or file) are not destructive. A write that replaces what readers see (a new current version, a restore, a published or rejected proposal) or cancels something is destructive, even though history keeps every earlier version. Descriptions say what a tool and its fields do, without telling the model what to do.

Limits (sizes, counts, rate limits, upload TTLs, retention) have defaults and optional vars. See [Limits](limits.md) and [wrangler.example.toml](../wrangler.example.toml).

## Sign-up source

When a first sign-in creates an account, core records where it came from in `signup_sources`, one row per new person
(`packages/core/src/identity/signup-source.js`, migration `0041_signup_sources.sql`). Then it calls
`lifecycle.accountCreated` with that row and the person's email. Core itself sends nothing.

- **method:** the sign-in choice (`google`, `github`, `email`, `password`), or empty for a single redirect provider.
- **surface:** `app` (the web app's sign-in or sign-up page), `assistant` (an MCP client's connect page) or `app_connect` (an App Connect app's consent page).
- **client_name, client_host:** for `assistant` and `app_connect`, the connecting client's name and its callback host.
- **invited:** 1 when a pending invitation let the address in.
- **utm_source, utm_medium, utm_campaign, utm_term, utm_content, referrer_host, landing_path:** first touch for the browser tab's session. The app reads the `utm_*` tags and the referring site's host when the visit starts, keeps them in `sessionStorage`, and removes the tags from the address bar. It sends them with sign-in as one `src` field. Core keeps them in the sign-in transaction across the provider round trip or the email confirmation. Only the referrer's host is kept, and only the first route segment (such as `#/signup`), never a document id.

All values are untrusted and only recorded. Nothing reads them for access. They are cut short and limited to a safe character set; anything malformed is dropped, and sign-in never fails because of them. A CLI device login can't create an account, so it never appears here. Existing accounts have no row.

## Ranked search

[Ranked search](ranked-search.md) adds a contentless D1 FTS5 index (inverted index only: titles and text are not stored in D1; text lives in R2) over current published heads, written in the same batch as every change by one module (`search/indexing.js`) and rebuilt from R2 by the cron, live permission filtering, opaque query-bound pagination, a Home search view, `/api/search`, `/v1/search` and the `search_artifacts` MCP tool. Sources: `packages/core/src/search/`.

## Templates

Project-scoped Markdown templates reuse artifact revisions and metadata history; identity and copy provenance are additive fields. Owner-only definition maintenance is enforced in the shared service and transaction fences. Both MCP transports, /v1 and the owner picker use the same implementation (`packages/core/src/templates/`). See [Document templates](templates.md) for date/retry semantics, /2 backup compatibility and rollback notes.

## Favorites

Favorites are kept per person on the server (`favorites`, migration 0039; `packages/core/src/favorites/service.js`), so every client the person uses shares them: Home and the document star in any browser (`/api/favorites`), and apps holding one of their API keys (`/v1/favorites`, limited to the key's projects). A favorite is never an access grant: every list and add checks the caller's current access in the same statement (membership or key scope, not trashed, published), so a favorite whose document became unreadable is hidden, not shown, and comes back if access returns. Favorites a browser kept in localStorage before this move to the server once, the next time Home or a star loads, and leave localStorage; view preferences (tab, sort, type) stay in the browser. Purging a project removes its favorites. Personal favorites are not audited (project audit logs are visible to admins). A Worker rolled back past 0039 ignores the table; the browser then shows no favorites until it is upgraded again.

## File types

File types in the browser UI (`packages/core/src/web/app.js.txt`, `packages/core/src/web/home.js.txt`): lists label files by their stored MIME type ("PNG image", "MP4 video", "PDF"), Home can filter and sort by type, and list rows show small thumbnails for images and videos. Thumbnails are drawn in the browser from the revision-pinned `/content` URL, lazily and within a per-minute budget, kept as 96px object URLs for the session and dropped on sign-out. The owner list route adds `mime` only with `?include=mime`, and owner search adds it for human sessions only, so MCP, `/v1` and default `/api` shapes are unchanged. No migration.
