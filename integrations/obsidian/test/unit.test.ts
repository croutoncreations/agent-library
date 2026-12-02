// Pure helpers: paths, frontmatter, folder mapping. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileNameFor, safeSegment, vaultPathFor, withSuffix, safeFolderPath } from "../src/paths.ts";
import { readLinkFields, setLinkFields, stripLinkFields } from "../src/frontmatter.ts";
import { libraryFolder } from "../src/push.ts";
import { normalizeBase } from "../src/api.ts";

test("titles become safe file names with one extension", () => {
  assert.equal(safeSegment('a/b\\c:d*e?f"g<h>i|j#k^l[m]'), "a-b-c-d-e-f-g-h-i-j-k-l-m-");
  assert.equal(safeSegment("  ..  "), "Untitled");
  assert.equal(safeSegment("x".repeat(300)).length, 120);
  assert.equal(fileNameFor("Plan", "markdown"), "Plan.md");
  assert.equal(fileNameFor("notes.md", "markdown"), "notes.md");
  assert.equal(fileNameFor("shot.PNG", "binary", "image/png"), "shot.PNG");
  assert.equal(fileNameFor("shot", "binary", "image/jpeg"), "shot.jpg");
  assert.equal(fileNameFor("photo.jpeg", "binary", "image/jpeg"), "photo.jpeg");
  assert.equal(fileNameFor("data", "json"), null, "JSON/CSV/HTML are not mirrored");
  assert.equal(fileNameFor("x", "binary", "application/zip"), null);
});

test("library folders map to vault subfolders; suffixes go before the extension", () => {
  assert.equal(vaultPathFor("Agent Library/Launch", "Reports/2026", "Q1.md"), "Agent Library/Launch/Reports/2026/Q1.md");
  assert.equal(vaultPathFor("Inbox", "", "a.md"), "Inbox/a.md");
  assert.equal(vaultPathFor("Inbox", "../../etc", "a.md"), "Inbox/etc/a.md", "no traversal out of the inbox");
  assert.equal(withSuffix("a/b.md", "local edit"), "a/b (local edit).md");
  assert.equal(withSuffix("a.b/c", "x"), "a.b/c (x)");
  assert.equal(safeFolderPath(" Agent: Library / x "), "Agent- Library/x");
});

test("frontmatter: add, replace and remove only the plugin's keys", () => {
  const plain = "# Title\n\nbody\n";
  const linked = setLinkFields(plain, { project: "p1", id: "art_1", revision: 3, url: "https://example.test/p/p1/a/art_1" });
  assert.equal(linked, '---\nagent-library-project: "p1"\nagent-library-id: "art_1"\nagent-library-revision: 3\nagent-library-url: "https://example.test/p/p1/a/art_1"\n---\n# Title\n\nbody\n');
  assert.deepEqual(readLinkFields(linked), { project: "p1", id: "art_1", revision: 3, url: "https://example.test/p/p1/a/art_1" });
  assert.equal(stripLinkFields(linked), plain, "round trip restores the exact note");

  const own = "---\ntags: [a, b]\ntitle: 'Keep: me'\n---\nText\r\nwith CRLF\r\n";
  const both = setLinkFields(own, { id: "art_2", revision: 1 });
  assert.match(both, /^---\ntags: \[a, b\]\ntitle: 'Keep: me'\nagent-library-id: "art_2"\nagent-library-revision: 1\n---\nText\r\nwith CRLF\r\n$/);
  assert.equal(stripLinkFields(both), own, "user frontmatter and line endings untouched");
  const bumped = setLinkFields(both, { revision: 2, proposal: null });
  assert.equal(readLinkFields(bumped).revision, 2);
  assert.equal((bumped.match(/agent-library-revision/g) ?? []).length, 1, "replaced, not duplicated");

  assert.equal(stripLinkFields("---\nnot closed\nbody"), "---\nnot closed\nbody", "unterminated block is not frontmatter");
  assert.equal(setLinkFields("---\nagent-library-id: \"x\"\n---\nb", { id: null }), "b", "removing the last key drops the empty block");
  assert.equal(readLinkFields('---\nagent-library-url: "a \\"q\\" b"\n---\n').url, 'a "q" b');
});

test("vault folders map to valid library folder paths", () => {
  assert.equal(libraryFolder("From Obsidian", "/Projects/Alpha"), "From Obsidian/Projects/Alpha");
  assert.equal(libraryFolder("", ""), "");
  assert.equal(libraryFolder("a", "b/../c/./d"), "a/b/c/d");
  assert.equal(libraryFolder("1/2/3/4/5", "6/7/8/9/10").split("/").length, 8, "at most 8 levels");
  assert.ok(libraryFolder("x".repeat(80), ["y".repeat(80), "z".repeat(80)].join("/")).length <= 200);
});

test("library URL: https or loopback only, origin only", () => {
  assert.equal(normalizeBase("https://library-mcp.example.com/mcp"), "https://library-mcp.example.com");
  assert.equal(normalizeBase(" http://127.0.0.1:8787/v1 "), "http://127.0.0.1:8787");
  assert.throws(() => normalizeBase("http://library.example.com"), /https/);
  assert.throws(() => normalizeBase("https://u:p@library.example.com"), /credentials/);
  assert.throws(() => normalizeBase("library.example.com"), /MCP host/);
});
