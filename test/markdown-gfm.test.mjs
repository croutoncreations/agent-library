// GFM constructs agents write constantly, rendered by the one Markdown renderer every reader sees
// (packages/core/src/markdown.js: the document preview API, template previews and the offline copy, which stores
// that server HTML). Table-driven input -> exact HTML, plus XSS and bounded-time checks. The code under test is the
// shipped module body (test/module-source.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { moduleScript } from "./module-source.mjs";

const { renderMarkdown } = new Function("__name", moduleScript("packages/core/src/markdown.js") + "; return { renderMarkdown };")((f) => f);
const A = (href, text = href) => `<a href="${href}" rel="noopener noreferrer nofollow" target="_blank">${text}</a>`;
const table = (rows) => { for (const [md, want] of rows) assert.equal(renderMarkdown(md), want, JSON.stringify(md)); };

test("inline: emphasis with * and _, strong with ** and __, strikethrough with ~~", () => table([
  ["_italic_", "<p><em>italic</em></p>"],
  ["__bold__", "<p><strong>bold</strong></p>"],
  ["*italic*", "<p><em>italic</em></p>"],
  ["**bold**", "<p><strong>bold</strong></p>"],
  ["~~strike~~", "<p><del>strike</del></p>"],
  ["a _b_ and __c__, (_d_) ~~e~~.", "<p>a <em>b</em> and <strong>c</strong>, (<em>d</em>) <del>e</del>.</p>"],
  ["**bold _and italic_**", "<p><strong>bold <em>and italic</em></strong></p>"],
  ["`_not_ **code**`", "<p><code>_not_ **code**</code></p>"],
]));

test("inline: intraword underscores and spaced delimiters are literal", () => table([
  ["snake_case_names and file_name_here", "<p>snake_case_names and file_name_here</p>"],
  ["call get_user_by_id() on a__b__c and x*y", "<p>call get_user_by_id() on a__b__c and x*y</p>"],
  ["\\_not em\\_ and \\*not em\\* and C:\\Users\\x", "<p>_not em_ and *not em* and C:\\Users\\x</p>"],
  ["foo_bar_ and _foo_bar", "<p>foo_bar_ and _foo_bar</p>"],
  ["2 * 3 * 4", "<p>2 * 3 * 4</p>"],
  ["a ~~ b ~~ c", "<p>a ~~ b ~~ c</p>"],
  ["_ spaced _", "<p>_ spaced _</p>"],
]));

test("inline: bare http(s) URLs and <url> autolinks become safe links; trailing punctuation stays outside", () => table([
  ["see https://example.com/a?b=1&c=2.", `<p>see ${A("https://example.com/a?b=1&amp;c=2")}.</p>`],
  ["(http://example.com/x_y_z)", `<p>(${A("http://example.com/x_y_z")})</p>`],
  ["https://en.example.org/wiki/A_(b)", `<p>${A("https://en.example.org/wiki/A_(b)")}</p>`],
  ["<https://example.com/_x_>", `<p>${A("https://example.com/_x_")}</p>`],
  ["https://example.com/*a*_b_", `<p>${A("https://example.com/*a*_b")}_</p>`],
  ["[docs](https://example.com/_x_) and https://example.com", `<p>${A("https://example.com/_x_", "docs")} and ${A("https://example.com")}</p>`],
  ["`https://example.com`", "<p><code>https://example.com</code></p>"],
  ["[**bold** link](https://example.com)", `<p>${A("https://example.com", "<strong>bold</strong> link")}</p>`],
  ["https:// alone and ftp://example.com", "<p>https:// alone and ftp://example.com</p>"],
]));

test("inline XSS: no raw HTML, no unsafe schemes, no attribute injection", () => {
  for (const md of [
    "_<img src=x onerror=alert(1)>_", "**<script>alert(1)</script>**", "~~<b onclick=x>s</b>~~",
    "[x](javascript:alert(1))", "[x](JaVaScRiPt:alert(1))", "[x](data:text/html,<script>x</script>)",
    'https://example.com/"onmouseover="alert(1)', "https://example.com/'onmouseover='alert(1)",
    '<https://example.com/"><script>x</script>>', '[x](https://example.com/"onclick="x)',
    "javascript:alert(1)", "\u00000\u0000 `c` \u00001\u0000",
  ]) {
    const html = renderMarkdown(md);
    assert.doesNotMatch(html, /<(?!\/?(p|a|em|strong|del|code)[ >])/i, `only renderer tags: ${md} -> ${html}`);
    assert.doesNotMatch(html, /<[^>]*\son[a-z]+=/i, `no event attribute: ${md} -> ${html}`);
    assert.doesNotMatch(html, /href="(?!https?:|mailto:)/i, `only safe schemes: ${md} -> ${html}`);
    for (const tag of html.match(/<a [^>]*>/g) ?? [])
      assert.match(tag, /^<a href="[^"<>]*" rel="noopener noreferrer nofollow" target="_blank">$/, `${md} -> ${tag}`);
  }
});

const CHECK = '<input type="checkbox" disabled>', CHECKED = '<input type="checkbox" disabled checked>';

test("task lists: [ ] and [x] items render as disabled checkboxes with a class, never interactive", () => table([
  ["- [ ] todo\n- [x] done\n- [X] Done too\n- plain", `<ul>\n<li class="task">${CHECK} todo</li>\n<li class="task">${CHECKED} done</li>\n<li class="task">${CHECKED} Done too</li>\n<li>plain</li>\n</ul>`],
  ["- [ ] _fix_ `a_b`", `<ul>\n<li class="task">${CHECK} <em>fix</em> <code>a_b</code></li>\n</ul>`],
  ["- [y] not a task\n- [ ]no space", "<ul>\n<li>[y] not a task</li>\n<li>[ ]no space</li>\n</ul>"],
  ["[ ] outside a list", "<p>[ ] outside a list</p>"],
]));

test("thematic breaks: ---, ***, ___ alone on a line are <hr>; setext h2 for text directly above ---", () => table([
  ["a\n\n---\n\nb", "<p>a</p>\n<hr>\n<p>b</p>"],
  ["***\n___\n- - -\n * * *\n-----", "<hr>\n<hr>\n<hr>\n<hr>\n<hr>"],
  ["Title text\n---\nbody", "<h2>Title text</h2>\n<p>body</p>"],
  ["Two line\ntitle\n---", "<h2>Two line title</h2>"],
  ["- a\n---", "<ul>\n<li>a</li>\n</ul>\n<hr>"],
  ["--\n**\n--- x", "<p>-- ** --- x</p>"],
  ["| a | b |\n|---|---|\n| 1 | 2 |", '<table><thead><tr><th scope="col">a</th><th scope="col">b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'],
  ["| a |\n|---|", '<table><thead><tr><th scope="col">a</th></tr></thead></table>'],
  ["```\n---\n```", "<pre><code>---</code></pre>"],
]));

test("lists: nesting by indentation, ordered start, outer numbering kept across nested lists", () => table([
  ["- a\n  - b\n    - c\n- d", "<ul>\n<li>a\n<ul>\n<li>b\n<ul>\n<li>c</li>\n</ul></li>\n</ul></li>\n<li>d</li>\n</ul>"],
  ["1. one\n   - x\n   - y\n2. two\n    1. sub\n3. three", "<ol>\n<li>one\n<ul>\n<li>x</li>\n<li>y</li>\n</ul></li>\n<li>two\n<ol>\n<li>sub</li>\n</ol></li>\n<li>three</li>\n</ol>"],
  ["5. five\n6. six", '<ol start="5">\n<li>five</li>\n<li>six</li>\n</ol>'],
  ["- a\n    - four spaces\n- b", "<ul>\n<li>a\n<ul>\n<li>four spaces</li>\n</ul></li>\n<li>b</li>\n</ul>"],
  ["1. a\n\n2. b\n\n3. c", "<ol>\n<li>a</li>\n<li>b</li>\n<li>c</li>\n</ol>"],
  ["1. a\n   continued\n2. b", "<ol>\n<li>a continued</li>\n<li>b</li>\n</ol>"],
  ["- a\n- b\n\nafter", "<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n<p>after</p>"],
  ["- a\nnot in list", "<ul>\n<li>a</li>\n</ul>\n<p>not in list</p>"],
  ["- a\n1. b", "<ul>\n<li>a</li>\n</ul>\n<ol>\n<li>b</li>\n</ol>"],
  ["* star\n* list", "<ul>\n<li>star</li>\n<li>list</li>\n</ul>"],
  ["007. bond", '<ol start="7">\n<li>bond</li>\n</ol>'],
]));

test("blockquotes: consecutive > lines form one quote; a blank > line splits paragraphs", () => table([
  ["> one\n> two", "<blockquote><p>one two</p></blockquote>"],
  ["> one\n>\n> two\n\nafter", "<blockquote><p>one</p>\n<p>two</p></blockquote>\n<p>after</p>"],
  ["> a\n\n> b", "<blockquote><p>a</p></blockquote>\n<blockquote><p>b</p></blockquote>"],
  ["> **bold** <b>x</b>", "<blockquote><p><strong>bold</strong> &lt;b&gt;x&lt;/b&gt;</p></blockquote>"],
]));

test("existing blocks keep working: headings, fences, art_ images, tables", () => {
  const image = (ref) => ref === "art_v1" ? { mime: "video/mp4", url: "/v/1" } : { mime: "image/png", url: "/i/" + ref };
  assert.equal(renderMarkdown("# H _x_\n\n```js\na_b_c **x**\n```\n![a_b_](art_img_1)\n\n![v](art_v1)", image),
    '<h1>H <em>x</em></h1>\n<pre><code>a_b_c **x**</code></pre>\n<p><img src="/i/art_img_1" alt="a_b_" loading="lazy" data-artifact="art_img_1"></p>\n' +
    '<p><video src="/v/1" controls playsinline preload="metadata" title="v" data-artifact="art_v1"></video></p>');
  assert.equal(renderMarkdown("![x](https://example.com/a.png)"), "<p>[image: x]</p>");
});

test("pathological inputs (~200KB) render in well under a second", () => {
  const N = 200_000;
  const inputs = {
    underscores: "_".repeat(N), stars: "*a".repeat(N / 2), tildes: "~~a ".repeat(N / 4), mixed: "_*~".repeat(N / 3),
    brackets: "[".repeat(N), links: "[a](x".repeat(N / 5), images: "![".repeat(N / 2), angles: "<https://a".repeat(N / 10),
    urls: "https://a.b/(".repeat(N / 13), urlParens: "https://a.b/" + ")".repeat(N), backticks: "`a".repeat(N / 2),
    backslashes: "\\".repeat(N), nest: Array.from({ length: N / 100 }, (_, k) => " ".repeat(k % 200) + "- x").join("\n"),
    quotes: "> a\n".repeat(N / 4), blanksInList: "- a" + "\n".repeat(N) + "x", hrLike: "- ".repeat(N / 2) + "x",
    taskLike: "- [ ] ".repeat(N / 6), dashes: "a\n---\n".repeat(N / 6), indentedContinuation: "- a\n" + "  b\n".repeat(N / 4),
  };
  for (const [name, md] of Object.entries(inputs)) {
    const t0 = performance.now();
    renderMarkdown(md);
    const ms = performance.now() - t0;
    assert.ok(ms < 500, `${name}: ${ms.toFixed(0)}ms`);
  }
});
