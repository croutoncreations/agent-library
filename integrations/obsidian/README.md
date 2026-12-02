# Agent Library for Obsidian

An Obsidian plugin that ties your vault to your Agent Library:

- **Agent inbox.** A read-only copy of the projects you choose, kept in a vault folder and updated as your agents write. Markdown documents become notes, and images and PDFs come along too. You can search, link and graph them like any other note.
- **Send to Agent Library.** Send a note (or a whole folder) to a project, so agents can read it. The note remembers its library document: sending it again saves a new version instead of making a copy, and you get its library link.

It uses the library's existing `/v1` HTTP API with an API key. Nothing on the server needs to change.

## Install (manual, until it's in the community directory)

```sh
cd integrations/obsidian
npm ci
npm run build          # writes dist/main.js and dist/manifest.json
```

Copy `dist/main.js` and `dist/manifest.json` into `<your vault>/.obsidian/plugins/agent-library/`, then turn the plugin on under **Settings → Community plugins**. Obsidian 1.11.4 or later is required (for secret storage).

## Set up

1. In your library, open **Connections → API keys** and create a key for Obsidian. Give it **Read** for the projects you want in the inbox and **Read/write** for the projects you'll send notes to. Keys expire (90 days at most), so you'll make a new one now and then.
2. In the plugin settings:
   - **Library URL**: your MCP host (for example `https://library-mcp.example.com`), the same host agents use. It's not the app URL.
   - **API key**: choose or create a secret. The key is kept in Obsidian's secret storage on this device. It isn't written to `data.json` or anywhere in the vault, so it's never synced or committed with the vault. Each device needs the key entered once.
   - Click **Load projects**, then turn on the projects you want in the inbox.

## Agent inbox

Each project is mirrored to `<Inbox folder>/<project title>/`, with the library's folders as subfolders. A note's frontmatter records where it came from:

```yaml
agent-library-project: "launch"
agent-library-id: "art_…"
agent-library-revision: 3
agent-library-url: "https://library.example.com/p/launch/a/art_…"
```

- **What's mirrored:** Markdown documents, and images, PDFs and videos. HTML pages, JSON and CSV are skipped; open them in the library.
- **When:** at startup, and then every 1–60 minutes (your choice), or on demand with **Sync agent inbox now** or the ribbon icon. Each check uses the library's [changes feed](../../docs/project-changes.md), so a check where nothing changed costs one request per project.
- **Edits, renames, moves and trash** in the library are applied in the vault. Trashed documents go to Obsidian's trash, so you can still recover them.
- **Your edits are never lost.** The inbox is read-only. If you edit an inbox note anyway, and the library then changes or trashes it, your version is kept next to it as `Note (local edit).md` before the library's version is written. To send a change back, use **Send to Agent Library** on the inbox note itself: it saves a new version of the same document.
- If the changes feed can't continue (a cursor older than 30 days, or the key's projects changed), the plugin takes a new checkpoint and compares the whole project instead. It never treats an error as "the project is empty".
- Turning a project off leaves its files where they are. Turning it back on picks them up again without making duplicates.

## Send to Agent Library

Use **Send current note to Agent Library** (command palette), or **Send to Agent Library** / **Send folder to Agent Library** in the file menu.

- **New notes** go to the project and folder set in the plugin settings. If **Project** is "Ask each time", you pick one. Sending a folder keeps its subfolders.
- **Notes you've sent before** update their own document: the plugin saves with the revision it last saw. If an agent or you changed the document in the library since then, you're asked before it's replaced. The library keeps every version, so the other one can be restored from History.
- **The library copy is your note as written**, minus the plugin's `agent-library-*` keys. Your own frontmatter stays.
- **Documents that require review**: your change becomes a proposal. Readers keep seeing the approved version until it's approved, and the note records `agent-library-proposal`.
- If the linked document was trashed, you're asked before a new copy is created.
- Retries are safe. Every write has an idempotency key derived from the note's content and the revision it started from, so a retry after a lost response never creates a second version. Rate limits (`429`) are retried after the time the library asks for.
- After a single send, the document's link is copied. **Copy Agent Library link for current note** copies it again later.

## Limits

These come from the library: 1 MiB per note, 1,000 items per project, folders up to 8 levels deep, and 20 writes per minute per key (sending a big folder takes a while). Obsidian syntax such as `[[wikilinks]]`, embeds and callouts is stored as written, but the library shows it as plain text for now.

## Development

```sh
npm ci
npm run check          # typecheck, unit tests, bundle check
```

- `src/api.ts`, `src/inbox.ts`, `src/push.ts`, `src/frontmatter.ts` and `src/paths.ts` don't import `obsidian`. They're tested against a real local library by `test/obsidian-plugin.test.mjs` in the repository's main suite (`npm test` at the root).
- `src/main.ts` is the Obsidian glue. `test/smoke.test.ts` loads the built bundle with a stand-in `obsidian` module and a running library. Set `AL_SMOKE_BASE` (MCP host URL) and `AL_SMOKE_KEY_FILE` (a file holding a key that can use projects `launch` and `notes`, or set `AL_SMOKE_INBOX` and `AL_SMOKE_PUSH`). It's skipped when they're not set.
