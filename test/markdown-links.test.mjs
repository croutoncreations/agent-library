// Emphasis must never rewrite a generated tag: "*" is legal in a URL (web.archive.org/web/*/example.com*), so a
// link's href and an image's alt text have to survive the emphasis pass unchanged. Runs the maintained module and the
// copy spliced into the shipped Worker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const load = (src) => new Function("__name", src + "; return { renderMarkdown };")((f) => f).renderMarkdown;
const worker = read("../src/index.js");
const start = worker.indexOf("// src/markdown.ts\n"), end = worker.indexOf("\n// src/", start + 1);
assert.ok(start > 0 && end > start, "Markdown module present in the built Worker");
const renderers = { module: load(read("../src/render/markdown.module.js")), worker: load(worker.slice(start, end)) };
const a = (url, text) => `<a href="${url}" rel="noopener noreferrer nofollow" target="_blank">${text}</a>`;
const image = () => ({ url: "/blob/x", mime: "image/png" });

for (const [name, render] of Object.entries(renderers)) {
  const is = (src, html) => assert.equal(render(src, image), `<p>${html}</p>`, src);

  test(`${name}: asterisks in a link URL stay in the href`, () => {
    is("[w](https://web.archive.org/web/*/example.com*)", a("https://web.archive.org/web/*/example.com*", "w"));
    is("[w](https://example.com/**/x/**)", a("https://example.com/**/x/**", "w"));
    // One asterisk in each of two links must not pair up across the tags.
    is("[w](https://example.com/a/*) and [v](https://example.com/b/*)", `${a("https://example.com/a/*", "w")} and ${a("https://example.com/b/*", "v")}`);
    // A stray asterisk in the text must not pair with one in a URL.
    is("5 * 3, see [w](https://example.com/*)", `5 * 3, see ${a("https://example.com/*", "w")}`);
  });

  test(`${name}: image alt text keeps its asterisks`, () => {
    is("![a *b* c](art_x)", '<img src="/blob/x" alt="a *b* c" loading="lazy" data-artifact="art_x">');
  });

  test(`${name}: emphasis still applies around and inside links`, () => {
    is("**[w](https://example.com/*)**", `<strong>${a("https://example.com/*", "w")}</strong>`);
    is("*see [w](https://example.com/a*b) now*", `<em>see ${a("https://example.com/a*b", "w")} now</em>`);
    is("[a **b** *c*](https://example.com/)", a("https://example.com/", "a <strong>b</strong> <em>c</em>"));
    is("*a **b** c* `*d*` 2 < 3 *e*", "<em>a <strong>b</strong> c</em> <code>*d*</code> 2 &lt; 3 <em>e</em>");
  });
}
