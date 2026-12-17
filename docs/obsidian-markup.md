# Obsidian syntax

A project can show its Markdown the way Obsidian does. Turn on **Obsidian syntax** in the project's header (owner only). It's off by default. It's useful for projects mirrored from or sent from a vault (see the [Obsidian plugin](../integrations/obsidian/README.md)).

Only the browser preview changes, along with offline copies saved from it. The stored text, version history, diffs, search, the API, MCP and exports stay exactly as written.

## What it renders

| Syntax | Shown as |
|---|---|
| `[[Note]]`, `[[Note\|label]]`, `[[Note#Heading]]` | A link to the document titled *Note* in the **same project**. Matching ignores case, and `Note.md` also matches. If no document matches, the text is shown dimmed. Headings aren't anchored yet; the link opens the document. |
| `![[image.png]]`, `![[clip.mp4]]` | The image or video titled `image.png` in the same project. A size (`![[a.png\|300]]`) is ignored. |
| `![[Note]]` (embedded note) | A link to the note. Notes aren't inlined. |
| `> [!note] Title` and following `>` lines | A callout box. Warning, danger, tip/success and quote types get their own colours; `+`/`-` folding markers are accepted, but the callout always shows open. |
| `==text==` | Highlighted text |
| `%%comment%%` (also across lines) | Hidden |
| YAML frontmatter at the top | Hidden |

Code spans and fenced code blocks are never changed.

## Safety

The renderer escapes first, as standard mode does: no HTML from the document is ever passed through.

- **Links stay in the project.** Link targets are looked up only among live (not trashed, published) items in the same project. They never resolve into another project, so a link can't reveal anything the reader couldn't already open.
- **Bounded work.** At most 100 distinct targets per document are resolved, with two queries per preview.
- **Callout types** must be a short name made of letters and dashes; anything else stays a plain quote.

## API

| Route (owner session) | |
|---|---|
| `GET /api/projects/{p}/markdown-settings` | `{ "flavor": "standard" \| "obsidian" }` |
| `PUT /api/projects/{p}/markdown-settings` | `{ "flavor": "obsidian" }`. Recorded in the audit log as `project.markdown_flavor`. |

Agents, API keys and App Connect apps can't read or change the setting.

## Migration and rollback

Migration `0019_markdown_flavor.sql` adds one table (`project_markdown_settings`). It's additive, and a Worker without the table treats every project as standard. Rolling the Worker back shows standard Markdown everywhere; the setting returns with the newer Worker. Backups don't include it (it's a display preference), so turn it on again after a restore.

The renderer is in `src/render/markdown.module.js`, enabled only by an explicit `opts.obsidian`. The setting, the preview wiring and the toggle are in `src/markdown-flavor/*`, integrated by `build-markdown-flavor.mjs`, the final build step. Tests are in `test/markdown-flavor.test.mjs`.
