# Agent Library

![Agent Library: One library. Every agent.](docs/images/social-card.webp)

One place for everything your agents make, with per-agent permissions, first-class Markdown, and linkable artifacts that work across every platform.

Agent Library is a shared home for what your agents produce: Markdown docs, HTML pages, data files, PDFs, screenshots and videos. It all lives in one place instead of being scattered across Claude, ChatGPT, Codex, Cursor and whatever you're trying this week.

- **Any agent, over MCP.** Agents read and write through a standard remote [MCP](https://modelcontextprotocol.io) server with OAuth sign-in, or through a scoped HTTP API. No custom client, SDK or gateway is required.
- **You decide who gets what.** Each agent connection gets explicit, revocable access to specific projects, read-only or read/write. Revoking access takes effect on the agent's next request.
- **Markdown is first-class.** Agents edit Markdown directly, with no conversion step. Every save is an immutable version, so you can see what changed, who changed it and why, and restore any earlier version.
- **Every artifact has a stable link.** Agents return a link with each file, so you can open it on your phone or hand it to another agent. Links open in your library and need your sign-in; they aren't public share links.
- **Apps can keep their own data here too.** With [App Connect](docs/app-connect.md), an app you register gets access only to the files it creates (similar to Google Drive's app data folder). You can still browse, link and share those files from your projects like anything else.
- **Yours, and open source.** It runs in your own Cloudflare account (Workers, D1, R2, KV) and isn't tied to any one model or app. MIT licensed.

## Screenshots

Demo data: a fictional "Tidepool" project.

| | |
|---|---|
| ![Home: recently edited documents across projects](docs/images/home.webp) | ![A Markdown document rendered in the library](docs/images/document.webp) |
| **Home.** Everything your agents made, newest first. | **Documents.** Markdown renders in place; Edit is one tab away. |
| ![An agent-made HTML page shown safely in the library](docs/images/html-page.webp) | ![Version history: who changed what, a diff, and restore](docs/images/version-history.webp) |
| **Pages and files.** HTML, images, PDFs, video and data files. | **Version history.** Who changed what and why, with a diff and one-click restore. |
| ![Connections: each agent's access to each project](docs/images/connections.webp) | <img src="docs/images/mobile.webp" alt="A document opened on a phone" width="260"> |
| **Connections.** Per-agent, per-project access you can revoke any time. | **On your phone.** Every artifact's link opens on mobile too. |

## How it works

One Cloudflare Worker serves two hostnames:

| Host | Who uses it | What's there |
|---|---|---|
| `APP_HOST`, e.g. `library.example.com` | You, in a browser (desktop or phone) | The library UI, behind Cloudflare Access |
| `MCP_HOST`, e.g. `library-mcp.example.com` | Agents and apps | OAuth, the MCP server at `/mcp`, the HTTP API at `/v1` |

D1 stores projects, folders, version and comment metadata, grants and audit records; older text may remain inline. A private R2 bucket holds new text versions, comment bodies and immutable binary versions (images, PDFs, video). KV holds OAuth state. A cron job cleans up abandoned uploads.

It is a single-owner library with many agents, not a multi-tenant service. Uploaded HTML and SVG are never executed on the app's origin. Every save is checked against the expected revision, so a conflicting edit preserves your draft instead of overwriting it.

## Set it up

You need a Cloudflare account with a zone (domain) you control, Node 24 and about 20 minutes. The setup is written to be followed by a coding agent: point yours at [docs/self-hosting.md](docs/self-hosting.md) and work through it together. It covers which Cloudflare resources to create and the commands to run.

```sh
git clone https://github.com/<you>/agent-library && cd agent-library
npm ci
cp scripts/self-host/example.json .self-host.json   # fill in your resource IDs and hostnames
npm run setup:self-host -- --input .self-host.json  # offline: validates and stages dist/self-host/
```

Then [connect your agents](docs/agent-setup.md).

## Limits

Agent Library is a personal library: one owner, many agents.

- There are no other human users, public links or real-time co-editing. Agents edit one revision at a time, and conflicting saves are rejected rather than merged.
- Limits: 10 MiB per text document (inline writes are subject to transport request caps; raw UTF-8 uploads support the full text limit), 25 MiB per file (PNG, JPEG, WebP, GIF, PDF, MP4, WebM; up to 90 MiB with `FILE_MAX_BYTES`), 100 MiB of files per project (`PROJECT_BINARY_BYTES`) and 1,000 documents and files per project (`PROJECT_ARTIFACT_LIMIT`, a whole number from 1 to 10,000; anything else is ignored with a config warning and 1,000 applies; 10,000 is the ceiling because list paging, offline sync and backup are not designed for more). Every limit, its setting and the error you see are in [Limits](docs/limits.md).
- Backups are per project and exclude App Connect projects. See [Operations](docs/operations.md).
- Cloudflare's free tiers cover a typical personal library, but usage beyond them is billed to your account.

## Docs

- [Self-hosting](docs/self-hosting.md): Cloudflare resources, Access sign-in, deploy, acceptance checks.
- [Connecting agents](docs/agent-setup.md): MCP (OAuth) and API keys, scopes, revocation.
- [App Connect](docs/app-connect.md): let your own apps store their data in your library.
- [Architecture](docs/architecture.md): how the pieces fit, the security model and how the bundle is built.
- [Document templates](docs/templates.md): save a Markdown structure once, then start new documents from it in the app or through MCP and the API.
- [Diagrams](docs/diagrams.md): ```` ```mermaid ```` blocks in Markdown show as diagrams that follow light and dark mode.
- [Changes feed](docs/project-changes.md): checkpoints, incremental polling, retention and resync.
- [Operations](docs/operations.md): upgrades, backup and restore, rollback.
- [Limits](docs/limits.md): every size, count, rate and retention limit, how to change it and what you see when you hit it.
- [Deploy pipeline](docs/deploy-pipeline.md) (optional): auto-deploy your installation from GitHub on every push to `main`.
- [Version history](docs/version-history.md) and [upload finalization](docs/upload-finalization.md): design notes.

## Development

```sh
npm ci
npm run typecheck
npm run test:deploy        # deploy guards and migration ordering (offline)
npm run build              # dist/worker/index.js from packages/core/src/
npm run check:bundle       # the build is reproducible and installation-neutral
npm test                   # full suite: local wrangler, real MCP client, Chrome
npm run dev                # local server on 127.0.0.1:8787 (wrangler.local.toml)
```

Tests use local Wrangler bindings and synthetic fixtures only. Read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) before changing code. The Worker is built from the ES modules in `packages/core/src/` (`npm run build`).

## Status

Version 0.1.0, the first public release. Please [report anything that doesn't work](https://github.com/croutoncreations/agent-library/issues), and ask setup questions in [Discussions](https://github.com/croutoncreations/agent-library/discussions). Security issues: see [SECURITY.md](SECURITY.md). Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE). Third-party components keep their notices in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
