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
   every 3 seconds while it's visible (for 10 minutes) and moves on when a new connection appears.
4. **Try it.** A prompt to copy; the page moves on when the first agent save arrives and links to the document.
5. **Add another.** The same picker, then **Finish setup** opens the welcome document.

## The welcome document

"Welcome to Agent Library", in Agent Artifacts: a short introduction and the four steps as a Markdown checklist. Each
`GET /api/onboarding` rewrites the checklist (as a new version, change note "Setup checklist updated") when a box
changes, **only** while the document is still exactly one of its generated states. Once the person edits it, it's
theirs and is never touched again. Trashing it is final: it is never recreated.

## API

| Request | Result |
|---|---|
| `GET /api/onboarding` | `steps`, `connections`, `done`, `guided`, `signup`, `last_save`, `agents`, `welcome`, `setup_done`, `dismissed`, `directory` and `catalog` (the agent list with URLs filled in). People only. |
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
