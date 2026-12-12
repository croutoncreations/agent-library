# Embedded Markdown editor

Run these from the repo root with Node from `.node-version`.

```sh
npm ci
npm ci --prefix editor
npm run build:design
npm run check:editor
npm run check:bundle
```

The historical CodeMirror adapter in `editor.js` remains unchanged. The production entry point in `library.js` adds optional Inline and Split modes for Markdown. Formatting commands dispatch edits through the existing editor. All views share its selection, undo history, draft recovery and revision-guarded save path. HTML continues to use the original source adapter.

The compiler includes the same Markdown module used by the Worker. Preview rendering stays local. Links are inert and media remain placeholders until saved Preview resolves them with project authorization. Live formatting pauses over 50,000 characters. Inline tables reveal Markdown when selected and render a live copy below the active table.

The final build step verifies the original module against `baselineModuleSha256` and its embedded bytes against `embeddedUnmodifiedSha256`. When changing the editor, review the source and compiler inputs before updating only `librarySha256` in `provenance.json` with the reported new editor hash. Rebuild and commit the Worker and manifests. The editor URL follows the new hash. Run `npm run check:editor` to independently verify the historical adapter and current bundle. The pinned lockfile and THIRD_PARTY_NOTICES.md cover all 21 bundled MIT packages.
