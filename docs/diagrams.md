# Diagrams in Markdown

Status: implemented for [Mermaid](https://mermaid.js.org/) 13.0.0. Sources: `packages/core/src/markdown.js` (fence marking), `packages/core/src/diagram-bundle.js` and `web/diagram-worker.js.txt` (renderer), the diagrams section of `web/app.js.txt` and `web/app.css.txt` (reader). Pin check: `npm run check:diagram`. Tests: `test/diagrams.test.mjs`.

## Writing a diagram

Put Mermaid source in a fenced code block with the `mermaid` language tag, the same syntax GitHub, GitLab and Obsidian use:

````markdown
```mermaid
flowchart LR
  accTitle: Request path
  Web["Web app"] -->|REST| API["Core API"]
  API <--> DB[("Database")]
```
````

Readers see a diagram in the Preview tab and in saved offline copies. Every Mermaid diagram type in 13.0.0 works: flowcharts, sequence, class, state, ER, Gantt, pie, mindmap, timeline, and the rest.

- **The source is kept.** The document stores only the text. Agents and the editor see the source, and **Show source** under a diagram shows it to readers too.
- **Errors show the source.** If Mermaid can't parse a block, the reader sees Mermaid's message (with line and column) and the source.
- **Accessible names.** A diagram's `accTitle` becomes its image description; without one, it's "Diagram (flowchart)" and so on.
- **Limits.** Mermaid refuses sources over 50,000 characters. At most 50 diagrams per document are drawn; any more stay as source. Diagrams are drawn one at a time; one that takes more than 20 seconds (60 for the first, which also waits for the renderer to download) is stopped and shows its source, and the rest carry on. Leaving a document drops its diagrams that haven't started.
- Only the exact language tag `mermaid` (any case) counts. Other tags, such as `dot` or `plantuml`, are ordinary code blocks.

## How it fits the app

1. **Server.** The Markdown renderer emits a `mermaid` fence as `<pre data-diagram="mermaid"><code>…escaped source…</code></pre>`. It's still escaped text, with a fixed attribute value; the fence's info string is never copied into the output. Every other fence renders exactly as before. The server never runs Mermaid.
2. **Renderer script.** The pinned Mermaid browser bundle plus `web/diagram-worker.js.txt` is one same-origin script, `/diagram.<sha16>.js`, served `immutable` (about 2.6 MB, 0.9 MB gzipped). It is downloaded only when a document has a diagram, and is then cached by the browser.
3. **Drawing.** The app starts that script as a dedicated **Web Worker**, once per page. The worker has no DOM: it receives the source and the colour scheme and returns finished SVG text, laid out by Mermaid's own font metrics.
4. **Showing.** The app shows each SVG as an `<img>` from a `blob:` URL. Images can't run script, load sub-resources or reach the page, so the app's CSP is unchanged: no `unsafe-inline`, no new sources (`worker-src 'self'` already allowed same-origin workers, and `img-src` allows `blob:`).

## Security

- Mermaid runs with `securityLevel: "strict"`: no HTML labels, click callbacks dropped, `javascript:` links removed. A diagram's own `%%{init}%%` or front matter can change its theme, but can't lower the security level or turn HTML labels back on: Mermaid 13 ignores both with a warning (tested).
- The SVG is displayed only as an image, and images don't run script or fetch anything. A reader can still open the image in its own tab (a same-origin `blob:` SVG document), so the app also strips anything runnable from the SVG text before showing it (`dgClean`: script, foreignObject, embedded frames, event handlers, `javascript:` links), and the app's CSP still applies there.
- The worker is same-origin but only ever receives document text the reader can already see. It makes no requests of its own.
- **Open original** is hidden in the full-size view, because a diagram's `blob:` URL is not a page to navigate to.

## Look

- **No white box.** The SVG has no background of its own, so the document's background shows through.
- **Follows the app's colour scheme.** Light mode uses a light palette and dark mode a dark one, both taken from the app's colours (`PALETTES` in `web/diagram-worker.js.txt`). When the device switches scheme, the diagrams on screen are redrawn. Results are cached per scheme (the most recent 200), so switching back is instant.
- A diagram that sets its own theme (front matter `theme: forest`, or `%%{init}%%`) keeps it: that's the author's choice.
- Labels use the fonts Mermaid measures with (Arimo/Arial/Helvetica). Because it's an image, the diagram can't use the app's web font. Text inside a diagram can't be selected; **Show source** is the way to copy it.
- Wide diagrams scale down to the reader column but keep at least 60% of their natural size, then scroll sideways inside their own box, so text stays readable on phones. Clicking a diagram (or the expand button) opens it full size.

## Offline

Saving a document for offline reading also fetches the renderer script into the browser's HTTP cache, so saved copies keep their diagrams. This is best effort: if the browser evicts the cache, a saved copy offline shows the diagram source instead. The renderer is not part of the cached app shell, so app updates stay small.

## Upgrading Mermaid

The version and the SHA-256 of `node_modules/mermaid/dist/mermaid.min.js` are pinned in `packages/core/src/diagram-bundle.js`, along with the hash of the served script; `npm ci` installs the exact version from the lockfile, and `npm run check:diagram` (CI) verifies all three. The build imports the file as text through `@agent-library/mermaid.txt` (`scripts/build.mjs`), always from this checkout's `node_modules`, also for the hosted entry. To upgrade:

1. Review the release notes, especially anything about `securityLevel`, HTML labels, links and the bundle's licence header.
2. Update `mermaid` in `package.json` (exact version), run `npm install`, then update `MERMAID_VERSION` and `MERMAID_SHA256`, and set `DIAGRAM_JS_SHA256` to the output of `node scripts/check-diagram.mjs --print`.
3. Update the Mermaid section of `THIRD_PARTY_NOTICES.md` from the new bundle's header.
4. Run `test/diagrams.test.mjs` and `npm run check:bundle`, which fails if the gzipped Worker goes over 2.5 MiB (the Workers Free plan allows 3 MiB).

## Not supported (yet)

- **Graphviz / DOT**: planned as a follow-up (`@viz-js/viz`, WebAssembly, about 0.5 MB gzipped), drawn by the same worker-to-image path.
- **PlantUML, D2, Kroki**: they need a Java render server, a very large WebAssembly build, or sending document content to a third-party service.
- Rendered HTML pages (`kind: html`) are untouched: they're sandboxed without scripts.
