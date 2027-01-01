# Agent instructions

Agent Library is a self-hosted home for everything your agents make: one Cloudflare Worker (UI, HTTP API, Streamable HTTP MCP and OAuth) on D1, private R2 and KV. See [README.md](README.md) for the product, and [docs/architecture.md](docs/architecture.md) for how it fits together.

**If `AGENTS.local.md` exists, read it first.** It holds the operator's installation-specific rules (their production, accounts, deploy approvals). Its rules take precedence over this file. It is gitignored, so git does not put it in new worktrees or cloud checkouts.

## Two kinds of task

1. **Setting up an installation for a user.** Follow [docs/self-hosting.md](docs/self-hosting.md) step by step. The user creates Cloudflare resources and enters secrets themselves; you prepare config and commands, and explain each account-changing step before it runs. Never paste, print or store secrets (`ACCESS_OIDC_CLIENT_SECRET`, API tokens). Put the installation's config in gitignored files only (`.self-host.json`, `wrangler.toml`, `deploy/production.json`). For automatic deploys from GitHub, see [Deploying](#deploying) below.
2. **Changing the code.** Read the rest of this file.

## How the deployable Worker is built

- The artifact is the committed, byte-pinned `src/index.js`. It is built by `npm run build:design`: `baseline/index.js` plus the maintained sources, applied by a chain of build steps (`build-*.mjs`). Each step patches exact, hash-pinned or once-matching regions and must leave every byte outside its modules unchanged. Each one writes a `*-preservation.json` manifest.
- Never edit `src/index.js` by hand. Edit the maintained sources:
  - `src/web/*`: browser UI, OAuth connect pages (`connect-pages.js`, `connect.css`) and the OAuth browser handoff (`oauth-handoff.js`).
  - `src/render/markdown.module.js`.
  - `src/api/publisher.ts` and `src/api/generations.ts` (App Connect). These are the only `.ts` files that ship.
  - The `.js` and `.css` files in the other `src/` folders, one folder per feature. To find the steps that use a folder, run for example `grep -l 'src/folders/' build-*.mjs`.
- Some shipped code has no source file. Its patch is in the build step itself, for example:
  - App Connect registration (app client fields, `PUT /api/app-clients/:id`): `build-app-connect-fixes.mjs`.
  - Per-project document cap (`PROJECT_ARTIFACT_LIMIT`): `build-artifact-limits.mjs`. The code in `src/auth.ts` is only a copy.
  - Rendered HTML page wrapper: `build-html-page-fixes.mjs`.
  - OAuth retry isolation: `build-oauth-idem-scope.mjs`.
- Then run `npm run build:design` and commit `src/index.js` together with every changed manifest. `npm run check:bundle` (CI) rebuilds in a temp copy and fails on any byte difference.
- All other `src/**/*.ts` files are an **older snapshot**. Editing one alone changes nothing that ships. Keep it consistent where cheap, but verify behavior against `src/index.js`.
- If a pinned region changes upstream in the chain, the build fails and prints the region's new hash. Re-review that region, then update its pin. Never loosen a pin or a preservation check to make a build pass.
- No installation-specific value belongs in code: hostnames, owners, gateways and callbacks all come from Worker vars (see `wrangler.example.toml`). Use `example.com`, `example.test` or `.invalid` names in code, tests and docs.

## Configuration files

| File | Committed | Purpose |
|---|---|---|
| `wrangler.local.toml` | yes | Local dev and tests only. Placeholder IDs; never deploy. |
| `wrangler.example.toml` | yes | Template for an installation's `wrangler.toml`. |
| `deploy/production.example.json` | yes | Template for the optional deploy pipeline's target. |
| `deploy/template/` | yes | Template for a private deploy repository (workflow and README). |
| `scripts/self-host/example.json` | yes | Template input for `npm run setup:self-host`. |
| `wrangler.toml`, `deploy/production.json`, `.self-host*.json` | **no** (gitignored) | One installation's real config. |

For a real installation, always pass `--env hosted` (or `--config <generated file>`) to wrangler. Without it, wrangler resolves the placeholder config.

## Deploying

Optional automation is described in [docs/deploy-pipeline.md](docs/deploy-pipeline.md). This repository holds no installation config or Cloudflare credentials. Each installation has its own **private deploy repository**, created from `deploy/template/`, which holds `wrangler.toml` and `deploy/production.json` (kept identical) and the deploy workflow.

- `.github/workflows/deploy.yml` runs CI on `main` and, if `vars.DEPLOY_REPO` and `secrets.DEPLOY_DISPATCH_TOKEN` are set, dispatches the commit to the deploy repo. With an active deploy repo, a merge to `main` is a production deploy. Otherwise it only runs CI, so forks never deploy.
- **Live drift refuses; it is never overwritten.** A live var that differs from the target may have been changed on purpose (e.g. a kill switch). To add or change a var deliberately, use `pendingVars` as described under "Adding or changing a var" in docs/deploy-pipeline.md.
- Never deploy by hand while the pipeline is active (the preflight refuses out-of-band versions), and never "fix" a refusal by editing production.
- Runners come from `vars.CI_RUNNER` (this repo) and `vars.DEPLOY_RUNNER` (deploy repo), falling back to `ubuntu-24.04`. Never hard-code a paid or self-hosted runner label in a workflow here: forks would queue forever.

## Rules for changes

- **Authorization:** API, MCP and App Connect share the same service and authorization logic. Every operation requires project scope and a currently valid grant, checked on every request, including content, Range and transfer requests. Administration and grant changes are human-only. There is no permanent-purge agent tool.
- **Concurrency:** every save sends the expected revision and keeps unsaved work on conflict. Retried mutations use idempotency keys. Keep the design small: sequential, revision-guarded edits, no CRDT.
- **Browser safety:** never execute uploaded HTML or SVG on the app origin.
- **Binary files:** move the bytes over authenticated HTTP. The exceptions are `upload_file` (base64 in the call, at most 2 MiB) and inline image previews.
- **OAuth callbacks:** exact match, with two built-in exceptions in `allowedRedirect`: ChatGPT's per-connector path and loopback addresses. Add no other patterns or wildcards. Built-in public client callbacks live in `HOSTED_CALLBACKS`. Anything installation-specific goes in the `OAUTH_EXTRA_REDIRECT_URIS` var, never in code.
- **App Connect hints:** `agentlib_project`/`agentlib_folder` and an app's registered suggested destination only pre-fill the consent form. They are bounded, escaped and never trusted: the owner confirms the destination and the server validates the project and folder pairing.
- **Migrations:** additive and retry-safe (`CREATE … IF NOT EXISTS`, `ALTER TABLE … ADD COLUMN` with a default), named `NNNN_snake_case.sql` and sorting after the last one. The previous Worker must keep working on the new schema, because Worker rollback does not undo migrations. Destructive SQL needs an explicit `-- owner-approved-destructive:` marker and a manual window (docs/deploy-pipeline.md#destructive-migrations).
- **Tests:** synthetic fixtures only; never real user content or health or other personal data. Use real harnesses (local `wrangler dev`, the official MCP SDK client, Chrome via Puppeteer), not just mocks. Every local listener takes its port from `test/ports.mjs` (`test/ports.test.mjs` enforces this). Don't make failing checks non-blocking or add retries to hide failures; find the cause.
- **Verification:** report honestly. A Cloudflare Access login redirect proves the gate, not that the app works. Skipped browser tests are not a pass. If your task includes a deploy, check the changed feature live in a real browser afterwards, using synthetic data only. If you can't sign in, say it is unchecked.
- **Secrets and accounts:** never ask for secrets in chat, print token values, feed them into prompts or commit them. Don't create cloud resources, DNS, Access policies, OAuth apps or billing changes unless the user explicitly asks for that step. If config looks missing, stop and report; never create replacement resources.
- **Toolchain:** Node per `.node-version`; Wrangler and esbuild are pinned exactly (the build checks the esbuild version). Upgrade them deliberately, with a full test run and `check:bundle`.

## Checks before handing back

Run the checks your change touches before you push: on your machine if they are light, otherwise in a VM. The full `npm test` starts local Workers and Chrome, so a VM suits it best; run it when you change what ships. Do not use CI to find failures. It is expensive, and every failed push pays for another round. Leave to CI only what neither can run.

`check:editor` needs `npm ci --prefix editor` first. If another worktree is running tests, set `AGENT_LIBRARY_TEST_PORT_OFFSET` (see CONTRIBUTING.md). The full set:

```sh
npm run typecheck && npm run test:self-host && npm run test:deploy && npm run check:editor && npm run check:bundle && npm run check:self-host-upload && npm test
```
