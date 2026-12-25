# Onboarding

How a new person gets from an empty account to agents saving into their library. Progress is never stored as a set of
flags. It is derived from real data on every read, so it can't drift.

| Step | Done when |
|---|---|
| `project` | The person can see at least one project. |
| `agent` | They have a live OAuth connection or API key (not revoked or expired). |
| `first_save` | An agent (OAuth, API key, App Connect or a grant) saved a version in one of their projects. The welcome document doesn't count. |
| `second_agent` | They have more than one live connection. |

## Guided setup (`#/welcome`)

New accounts from a **direct sign-up** get guided setup: the app's sign-up page (`signup_sources.surface = 'app'`),
not invited. The first time they reach Home, it opens `#/welcome` once. Finishing or skipping it records `setup_done_at`.
Everyone else, including people who signed up while connecting an assistant or through App Connect, or by invitation,
sees a small **Finish setting up** card on Home instead until every step is done or they hide it (`dismissed_at`).

1. **Starter project.** Opening setup creates **Agent Artifacts** in the personal workspace, with a welcome document
   (below), if the person has no project yet. `POST /api/onboarding/start` is idempotent.
2. **Pick an agent.** A fixed list with each product's icon (`onboarding/agents.js`, logos in `agent-icons.js` served at
   `/icons/agents/<key>.png`): ChatGPT, Claude, Claude Code, Codex, Grok Bot, Muse, Cursor, Hermes, Instinct, then
   **Another agent** and **A script or bot**. If the person signed up through a known assistant, it's preselected.
3. **Connect.** Steps for that agent with this installation's URLs filled in. ChatGPT and Claude use their connector
   directory listing when `CONNECTOR_DIRECTORY_LINKS` names one, else the custom-connector steps. Instinct and other
   agents without MCP use [agent connect](agent-setup.md#agents-without-mcp). The page checks `GET /api/onboarding`
   every 3 seconds while visible or in a dedicated Claude popup (for 10 minutes). **Check connection** checks immediately. For Claude, setup
   waits for a new live connection with Claude's exact callback and authenticated MCP activity. Consent alone,
   another app connecting or a new API key cannot confirm it. The guided Claude setup tab opened from Connections closes after success.
   In a regular library tab, **Done** returns to Home.
4. **Try it.** A prompt to copy; the page moves on when the first agent save arrives and links to the document.
5. **Add another.** The same picker, then **Finish setup** opens the welcome document.

## One-tab sign-up

Creating an account with an email and password finishes in the tab where it started, on the app's **Create your
account** page and on an assistant's connect page (**Create an account** under the password form, which now opens in the
same tab instead of a new one). After **Create account** the tab shows **Check your email** and continues by itself
(`identity/signup-wait.js`):

- **The link, in the same browser.** The waiting tab notices within a few seconds (a small same-origin script checks
  `GET /auth/signup/status`), then continues: into the app, or on the connect page to choosing what the assistant can
  use. The link's own tab says so and offers to continue there instead.
- **The code from the email.** Typed into the waiting tab, from any device. It needs the upstream's
  `passwordSignUpVerify` (hosted: Supabase `POST /verify`, with `{{ .Token }}` in the confirmation email template; its
  length is the project's Email OTP length, 8 on hosted). Each try counts against the address like a password attempt,
  and five wrong codes end the sign-up.
- **The link in another browser** (another device, or a mail scanner opening links) confirms nothing and signs nobody
  in: someone could have started a sign-up with another person's address. The page says to open it where the sign-up
  started, or to use the code there. There is no password fallback: it would let whoever started the sign-up finish it
  once anyone confirmed the address.

For this, the link must not confirm the address when it's opened. With an upstream that implements
`passwordSignUpConfirm`, the email links straight to our callback with a token hash (hosted template:
`{{ .RedirectTo }}&token_hash={{ .TokenHash }}`), and core confirms it (Supabase `POST /verify {type: "signup",
token_hash}`) only in the browser holding the binding cookie. Links in the upstream's default form (its own `/verify`
first, then `?code=`) are refused when the upstream implements `passwordSignUpConfirm` (logged as
`signup_link_wrong_template`): the upstream would already have confirmed the address in whatever browser opened it.
Confirming (link or code) also sets the password typed in the waiting browser, held in the record encrypted under a
key derived from the binding cookie: an earlier unconfirmed sign-up for the same address, by anyone, can leave its own
password on the upstream user, and confirming must not hand that person the account. The upstream checks that the
confirmed address is the sign-up's own before setting anything (a leaked token landed on someone else's sign-up does
nothing). Confirming and setting the password are two requests, so password sign-in for the address is held while they
run; if the address got confirmed but the password couldn't be set, the hold stays (24 hours) until a password reset, and
the page says to use Forgot password?. Wrong or spent link tokens count
like wrong codes. The app host limits `/auth/callback` and `/auth/signup/*` per IP.

Every step needs the browser's binding cookie (`__Host-al_signup`) and the host the sign-up started on, so the id in the
URL alone does nothing. The record (KV `sgn:<hash>`, an hour from the start, never extended) holds the PKCE verifier
and, on the connect page, the approved authorization request, so a slow email doesn't run into the OAuth library's
10-minute consent transaction. On the connect page the consent is used before the account is created, so an expired or
foreign consent creates and emails nothing; a fixable mistake (a weak password) comes back with a fresh consent for the
same request. Status polling has its own rate counter, so waiting tabs never use up `/authorize`'s.

## Already signed in on the connect page

The connect page lives on the MCP host and can't read the app's session cookie. With browser sign-in on, an
unflagged app's connect page first sends the browser to `APP_HOST/auth/consent-session` (one instant refresh there, so
the app's SameSite=Strict cookie is sent) and straight back to `MCP_HOST/authorize/resume`. A signed-in person gets a
single-use code (KV, 2 minutes) bound to that consent's handle and goes straight to choosing what to share; everyone else
sees the sign-in options as before. The code only works in the browser that holds the consent's own binding cookie, and
the person still chooses projects and clicks Connect. The app host mints a code only for a live, unflagged consent
(its `cxrisk` record), at most 30 a minute per IP. A flagged app (impersonation warning) never skips sign-in.

## The welcome document

"Welcome to Agent Library", in Agent Artifacts: a short introduction and the four steps as a Markdown checklist. Each
`GET /api/onboarding` rewrites the checklist (as a new version, change note "Setup checklist updated") when a box
changes, **only** while the document is still exactly one of its generated states. Once the person edits it, it's
theirs and is never touched again. Trashing it is final: it is never recreated.

## API

| Request | Result |
|---|---|
| `GET /api/onboarding` | `steps`, `connections`, `claude_connected_at` (creation time of the newest live Claude connection with MCP activity, or null), `done`, `guided`, `signup`, `last_save`, `agents`, `welcome`, `setup_done`, `dismissed`, `directory` and `catalog` (the agent list with URLs filled in). People only. |
| `PATCH /api/onboarding` | `{ agents?: [key], setup_done?: true, dismissed?: true }`. Agent keys are `[a-z0-9-]{1,32}`, at most 12. |
| `POST /api/onboarding/start` | Creates the starter project and welcome document (201), or returns the existing ones. |

State lives in the `onboarding` table (migration 0043): only what can't be derived.

## Agent-side hint

While no agent has saved anything in the projects a connection can use, `connection_info` (MCP) and
`GET /v1/connection-info` (API keys) include `getting_started`: one plain-text paragraph suggesting the agent offer to
save something useful as a first document. It disappears once there is agent content.

## Onboarding emails (installation hook)

Core keeps the email state and gives an installation what it needs to send a setup sequence from its own cron:

- `lifecycle.cron(env)` runs on every scheduled tick, after core's cleanup jobs. Failures are logged and never affect core.
- `onboardingEmailCandidates(env, { days, limit })` returns recent sign-ups (from `signup_sources`) who haven't
  unsubscribed, with their progress (`steps`, `last_save`) and which emails were already sent or skipped (`sent`).
- `markOnboardingEmail(env, principalId, key)` records an email as sent or skipped. Record before sending, so an
  overlapping run can't send twice.
- `onboardingEmailToken(env, principalId)` returns the person's unsubscribe token. The token can only turn these emails
  off. `onboardingEmailsOff(env, token)` does that.

Core sends no email itself; the self-host package doesn't use these hooks.

## Configuration

| Var | Meaning |
|---|---|
| `CONNECTOR_DIRECTORY_LINKS` | JSON, e.g. `{"claude": "https://…", "chatgpt": "https://…"}`. Only `https` URLs are used; anything else is ignored. Unset: custom-connector steps. |
