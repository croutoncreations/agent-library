// Obsidian syntax per project (docs/obsidian-markup.md): the renderer's opt-in Obsidian mode, the owner setting and
// the preview route against the real Worker (local wrangler dev). Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { startServer, agentHttp, grant, key, sha256 } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";
import { makePng } from "./make-fixtures.mjs";

const moduleSrc = readFileSync(new URL("../src/render/markdown.module.js", import.meta.url), "utf8");
const { renderMarkdown, obsidianRefs } = new Function("__name", moduleSrc + "; return { renderMarkdown, obsidianRefs };")((f) => f);

const DOC = [
  "---", "tags: [plan]", 'agent-library-id: "art_x"', "---",
  "# Plan %%private note%%", "",
  "See [[Checklist]], [[Missing|this]] and [[Checklist#Risks]].",
  "==key== point `[[code]]` <script>alert(1)</script> [[a<b>\"c]]",
  "![[chart.png|300]] ![[nope.png]]", "",
  "> [!warning]- Careful <i>", "> body [[Checklist]]", ">", "> second", "",
  "> plain quote", "%%", "hidden", "%%", "after", "```", "%% kept %% [[kept]]", "```",
].join("\n");
const image = (ref) => (ref === "art_img" ? { url: "/api/p/content", mime: "image/png" } : null);
const OB = { obsidian: true, link: (t) => (t === "Checklist" ? "#/p/p1/a/art_1" : null), media: (t) => (t === "chart.png" ? { ref: "art_img" } : null) };

test("renderer: standard mode is unchanged (opt-in only)", () => {
  assert.equal(renderMarkdown(DOC, image), renderMarkdown(DOC, image, undefined));
  assert.equal(renderMarkdown(DOC, image), renderMarkdown(DOC, image, { obsidian: false }));
  assert.match(renderMarkdown(DOC, image), /\[\[Checklist\]\]/, "wikilinks stay literal text");
});

test("renderer: Obsidian mode renders wikilinks, embeds, callouts, highlights; hides frontmatter and comments", () => {
  const html = renderMarkdown(DOC, image, OB);
  assert.ok(!html.includes("agent-library-id") && !html.includes("tags: [plan]"), "frontmatter hidden");
  assert.ok(!html.includes("private note") && !html.includes("hidden"), "%%comments%% removed");
  assert.match(html, /<a class="wikilink" href="#\/p\/p1\/a\/art_1">Checklist<\/a>/);
  assert.match(html, /<span class="wikilink unresolved" title="Not in this project">this<\/span>/);
  assert.match(html, />Checklist &gt; Risks<\/a>/);
  assert.match(html, /<mark>key<\/mark>/);
  assert.match(html, /<code>\[\[code\]\]<\/code>/, "no wikilinks inside inline code");
  assert.match(html, /<img src="\/api\/p\/content" alt="chart.png" loading="lazy" data-artifact="art_img">/, "size is not a label");
  assert.match(html, /<span class="wikilink unresolved"[^>]*>nope.png<\/span>/);
  assert.match(html, /<div class="md-callout md-callout-warning"><p class="md-callout-title">Careful &lt;i&gt;<\/p><p>body <a class="wikilink"/);
  assert.match(html, /<blockquote>plain quote<\/blockquote>/);
  assert.match(html, /<pre><code>%% kept %% \[\[kept\]\]<\/code><\/pre>/, "code blocks untouched");
  assert.match(html, /<p>after<\/p>/);
});

test("renderer: Obsidian mode never emits raw HTML from the source", () => {
  const html = renderMarkdown(DOC, image, OB);
  assert.ok(!/<script|<i>|<b>/.test(html), html);
  assert.match(html, /a&lt;b&gt;&quot;c/, "unresolved target text is escaped");
  const evil = renderMarkdown('[[x" onmouseover="alert(1)]] > [!x" onclick=1] t', null, { obsidian: true, link: () => '#/p/x" onclick="y' });
  assert.ok(!/ onmouseover="| onclick="/.test(evil), evil);
  // Defense in depth: a resolver that misbehaves can't inject a scheme or attributes.
  const rogue = { obsidian: true, link: () => "javascript:alert(1)", media: () => ({ ref: 'x" onerror="1' }) };
  const r = renderMarkdown("[[a]] ![[b.png]]", (ref) => ({ url: "/c/" + ref, mime: "image/png" }), rogue);
  assert.ok(!/javascript:|onerror/.test(r), r);
  // NUL (the placeholder delimiter) in a document can't splice placeholders.
  assert.ok(!/\u0000/.test(renderMarkdown("[[\u00000\u0000]] `\u00001\u0000`", null, OB)));
  // Callout types are a fixed shape; anything else stays a plain quote.
  assert.match(renderMarkdown("> [!no te] x", null, OB), /<blockquote>/);
});

test("renderer: references are collected once, outside comments and frontmatter, bounded", () => {
  assert.deepEqual(obsidianRefs(DOC), ["Checklist", "Missing", "code", "a<b>\"c", "chart.png", "nope.png", "kept"]);
  const many = Array.from({ length: 300 }, (_, i) => `[[n${i}]]`).join(" ");
  assert.equal(obsidianRefs(many).length, 100);
});

// ---------- real Worker ----------
const PORT = SERVER_PORTS["markdown-flavor"];
const P = "mf-vault";
let s, h, agent, ids = {};
const base = `/api/projects/${P}`;

before(async () => {
  s = await startServer("markdown-flavor", PORT);
  h = await s.login();
  assert.equal((await h.req("POST", "/api/projects", { id: P, title: "Vault" })).status, 201);
  const mk = async (title, body) => (await h.req("POST", `${base}/artifacts`, { title, body })).body.artifact_id;
  ids.check = await mk("Checklist", "# Checklist");
  ids.doc = await mk("Plan", "See [[Checklist]] and [[checklist.md|again]] and [[Elsewhere]].\n\n![[chart.png]]\n\n> [!tip] Hint\n> ==yes==\n");
  const png = makePng(4, 4);
  const b = await h.req("POST", `${base}/uploads`, { title: "chart.png", mime: "image/png", size: png.length, sha256: sha256(png) }, { idem: key("ub") });
  await h.req("PUT", b.body.put_url, undefined, { raw: png, headers: { "content-type": "application/octet-stream" } });
  ids.png = (await h.req("POST", `${base}/uploads/${b.body.upload_id}/finish`, {}, { idem: key("uf") })).body.artifact_id;
  const other = "mf-other";
  await h.req("POST", "/api/projects", { id: other, title: "Other" });
  await h.req("POST", `/api/projects/${other}/artifacts`, { title: "Elsewhere", body: "x" });
  const g = await grant(h, P, "flavor agent");
  agent = agentHttp(s.base, g.token);
});
after(async () => { await s?.stop(); });

const preview = async () => (await h.req("GET", `${base}/artifacts/${ids.doc}/preview`)).body.html;

test("server: projects default to standard Markdown", async () => {
  assert.deepEqual((await h.req("GET", `${base}/markdown-settings`)).body, { flavor: "standard" });
  assert.match(await preview(), /\[\[Checklist\]\]/);
});

test("server: the owner turns Obsidian syntax on; the preview resolves links and embeds in the same project", async () => {
  const r = await h.req("PUT", `${base}/markdown-settings`, { flavor: "obsidian" });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.flavor, "obsidian");
  const html = await preview();
  assert.match(html, new RegExp(`<a class="wikilink" href="#/p/${P}/a/${ids.check}">Checklist</a>`));
  assert.match(html, new RegExp(`<a class="wikilink" href="#/p/${P}/a/${ids.check}">again</a>`), "case-insensitive, .md optional");
  assert.match(html, /<span class="wikilink unresolved"[^>]*>Elsewhere<\/span>/, "never resolves into another project");
  assert.match(html, new RegExp(`<img src="/api/projects/${P}/artifacts/${ids.png}/content" alt="chart.png"`));
  assert.match(html, /md-callout-tip/); assert.match(html, /<mark>yes<\/mark>/);
  // Stored text is untouched.
  assert.match((await h.req("GET", `${base}/artifacts/${ids.doc}`)).body.body, /^See \[\[Checklist\]\]/);
});

test("server: a document with many links stays within D1 bind limits", async () => {
  const body = Array.from({ length: 150 }, (_, i) => `[[Note ${i}.md]]`).join(" ") + " [[Checklist]]";
  const id = (await h.req("POST", `${base}/artifacts`, { title: "Index", body })).body.artifact_id;
  const r = await h.req("GET", `${base}/artifacts/${id}/preview`);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal((r.body.html.match(/wikilink unresolved/g) || []).length, 151, "past the lookup bound, targets show unresolved");
});

test("server: a trashed link target stops resolving", async () => {
  const cur = (await h.req("GET", `${base}/artifacts`)).body.artifacts.find((a) => a.id === ids.check);
  assert.equal((await h.req("PATCH", `${base}/artifacts/${ids.check}`, { expected_meta_version: cur.meta_version, trashed: true })).status, 200);
  assert.match(await preview(), /<span class="wikilink unresolved"[^>]*>Checklist<\/span>/);
  const t = (await h.req("GET", `${base}/artifacts?trashed=1`)).body.artifacts.find((a) => a.id === ids.check);
  await h.req("PATCH", `${base}/artifacts/${ids.check}`, { expected_meta_version: t.meta_version, trashed: false });
});

test("server: the setting is owner-only and validated", async () => {
  assert.equal((await h.req("PUT", `${base}/markdown-settings`, { flavor: "github" })).status, 400);
  assert.equal((await h.req("PUT", `${base}/markdown-settings`, { flavor: "standard" }, { noCsrf: true })).status, 403);
  assert.equal((await agent("PUT", `${base}/markdown-settings`, { flavor: "standard" })).status, 403);
  assert.equal((await agent("GET", `${base}/markdown-settings`)).status, 403);
  assert.equal((await h.req("GET", "/api/projects/nope/markdown-settings")).status, 404);
  assert.equal((await h.req("GET", `${base}/markdown-settings`)).body.flavor, "obsidian", "unchanged by refused writes");
  const audit = (await h.req("GET", `${base}/audit`)).body;
  assert.ok(JSON.stringify(audit).includes("project.markdown_flavor"));
  assert.equal((await h.req("PUT", `${base}/markdown-settings`, { flavor: "standard" })).body.flavor, "standard");
  assert.match(await preview(), /\[\[Checklist\]\]/, "back to standard");
});
