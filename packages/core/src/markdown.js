import { __name } from "./runtime.js";

var esc2 = /* @__PURE__ */ __name((s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"), "esc");
function imageRefs(src) {
  return [...new Set([...src.matchAll(/!\[[^\]]*\]\((art_[A-Za-z0-9_-]{1,64})\)/g)].map((m) => m[1]))].slice(0, 50);
}
var LINK_ATTRS = 'rel="noopener noreferrer nofollow" target="_blank"';
var anchor = (url, html) => `<a href="${esc2(url)}" ${LINK_ATTRS}>${html}</a>`;
// Emphasis on already-escaped text. Every pattern's content is a negated class of its own delimiter, so each attempt
// stops at the next delimiter (linear, no catastrophic backtracking). Delimiters must hug non-space text; "_"/"__"
// must not touch a letter, digit or "_" outside (snake_case_names stay literal); "*" may be intraword like GFM.
function emphasis(s) {
  return s
    .replace(/\*\*(?=[^\s*])([^*]*[^\s*])\*\*/g, "<strong>$1</strong>")
    .replace(/(?<![\p{L}\p{N}_])__(?=[^\s_])([^_]*[^\s_])__(?![\p{L}\p{N}_])/gu, "<strong>$1</strong>")
    .replace(/\*(?=[^\s*])([^*]*[^\s*])\*/g, "<em>$1</em>")
    .replace(/(?<![\p{L}\p{N}_])_(?=[^\s_])([^_]*[^\s_])_(?![\p{L}\p{N}_])/gu, "<em>$1</em>")
    .replace(/(?<!~)~~(?=[^\s~])([^~]*[^\s~])~~(?!~)/g, "<del>$1</del>");
}
// GFM extended autolink end: trailing punctuation is not part of the URL; a ")" only when it is unbalanced.
function trimUrl(u) {
  let end = u.length, open = 0, close = 0;
  for (const c of u) { if (c === "(") open++; else if (c === ")") close++; }
  while (end > 0) {
    const c = u[end - 1];
    if (".,:;!?*_~'\"".includes(c)) end--;
    else if (c === ")" && close > open) { close--; end--; }
    else break;
  }
  return u.slice(0, end);
}
// Escape-first inline renderer. Code spans, backslash escapes, images, links and autolinks are rendered from the raw
// text into finished HTML and parked behind \0N\0 placeholders (renderMarkdown replaces source NULs, so they cannot
// forge one); the remaining text is escaped, gets emphasis, and the placeholders are restored. No source markup is emitted.
function inline(raw, image) {
  const holds = [], plains = [];
  const hold = (html, text) => {
    holds.push(html);
    plains.push(unhold(text));
    return `\0${holds.length - 1}\0`;
  };
  const restore = (s) => s.replace(/\0(\d+)\0/g, (_, i) => holds[Number(i)]);
  const unhold = (s) => s.replace(/\0(\d+)\0/g, (_, i) => plains[Number(i)]);
  const span = (s) => restore(emphasis(esc2(s)));
  let s = raw.replace(/`([^`]+)`/g, (m, c) => hold(`<code>${esc2(c)}</code>`, m));
  s = s.replace(/\\([!-\/:-@\[-`{-~])/g, (_, c) => hold(esc2(c), c));
  s = s.replace(/!\[([^\[\]]*)\]\(([^()\s]+)\)/g, (m, altRaw, refRaw) => {
    const alt = esc2(unhold(altRaw)), ref = unhold(refRaw);
    const m2 = image && /^art_[A-Za-z0-9_-]{1,64}$/.test(ref) ? image(ref) : null;
    if (!m2) return hold(`[image: ${alt}]`, m);
    if (m2.mime.startsWith("video/"))
      return hold(`<video src="${esc2(m2.url)}" controls playsinline preload="metadata" title="${alt}" data-artifact="${ref}"></video>`, m);
    return hold(`<img src="${esc2(m2.url)}" alt="${alt}" loading="lazy" data-artifact="${ref}">`, m);
  });
  s = s.replace(/\[([^\[\]]+)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)?)\)/g, (m, text, urlRaw) => {
    const url = unhold(urlRaw);
    return /^(https?:|mailto:)/i.test(url) ? hold(anchor(url, span(text)), unhold(text)) : text;
  });
  s = s.replace(/<(https?:\/\/[^\s<>\0]+)>/gi, (_, url) => hold(anchor(url, esc2(url)), url));
  s = s.replace(/(?<![A-Za-z0-9])https?:\/\/[A-Za-z0-9][^\s<>\0]*/gi, (m) => {
    const url = trimUrl(m);
    return hold(anchor(url, esc2(url)), url) + m.slice(url.length);
  });
  return span(s);
}
// GFM pipe tables. A table is a header row, a delimiter row (---, :--, --:, :-:) with the same number of
// cells, then body rows until a blank or non-pipe line. Cells split on unescaped "|" outside inline code;
// "\|" renders a literal pipe. Every cell goes through the same escape-first inline renderer as paragraphs,
// so no raw HTML is ever produced. Alignment is emitted as a class (no inline style; the app CSP forbids it).
function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "", code = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; }
    if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      code = code === 0 ? n : (code === n ? 0 : code);
      cur += s.slice(i, i + n); i += n - 1; continue;
    }
    if (c === "|" && code === 0) { cells.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}
// Line breaks inside a pipe-table cell. GFM has no multi-line cell syntax; the standard convention is an inline
// <br>. Only these exact tokens are recognized, case-insensitively: <br>, <br/>, <br /> (whitespace before the
// slash/close only, no attributes). They are honored only OUTSIDE inline code and not after a backslash; everything
// else, including any other tag or a <br> with attributes, stays escaped text. Each segment is rendered by the normal
// escape-first inline renderer and segments are joined with a server-generated <br>, so no source markup is passed on.
var CELL_BR = /^<br[ \t]*\/?>/i, CELL_MAX_BREAKS = 32;
// Inline-code spans in a cell, matched like inline(): a backtick run opens, the next run of the same length closes;
// a run that never closes is plain text. Returns [start, end) ranges (linear: each run is examined once).
function codeRanges(cell) {
  const runs = [];
  for (let i = 0; i < cell.length; i++) if (cell[i] === "`") { let n = 1; while (cell[i + n] === "`") n++; runs.push([i, n]); i += n - 1; }
  const out = [], nextOfLen = new Map();
  for (let k = runs.length - 1; k >= 0; k--) { runs[k][2] = nextOfLen.get(runs[k][1]); nextOfLen.set(runs[k][1], k); }
  for (let k = 0; k < runs.length; k++) { const close = runs[k][2]; if (close !== void 0) { out.push([runs[k][0], runs[close][0] + runs[close][1]]); k = close; } }
  return out;
}
function cellSegments(cell) {
  if (cell.indexOf("<") < 0) return [cell];
  const code = codeRanges(cell), segs = [];
  let start = 0, r = 0;
  for (let i = 0; i < cell.length && segs.length < CELL_MAX_BREAKS; i++) {
    while (r < code.length && code[r][1] <= i) r++;
    if (r < code.length && code[r][0] <= i) { i = code[r][1] - 1; continue; }
    if (cell[i] === "<" && cell[i - 1] !== "\\" && (cell[i + 1] === "b" || cell[i + 1] === "B")) {
      const m = CELL_BR.exec(cell.slice(i, i + 16));
      if (m) { segs.push(cell.slice(start, i)); i += m[0].length - 1; start = i + 1; }
    }
  }
  segs.push(cell.slice(start));
  return segs;
}
// Joined with " <br>": the space is collapsed before the break when rendered, but keeps the words apart in
// textContent (screen-reader table labels and the cards' column labels read "Owner Team", not "OwnerTeam").
function renderCell(cell, inline_) {
  return cellSegments(cell).map((s) => inline_(s.trim())).join(" <br>");
}
// Bounds keep rendering linear and the output proportional to the input (no padding blow-up, no deep recursion).
// TABLE_MAX_CELLS is a budget for the WHOLE document (all tables together), so repeated tables cannot multiply output.
var TABLE_MAX_LINE = 4096, TABLE_MAX_COLS = 64, TABLE_MAX_CELLS = 20000;
// Delimiter row, checked without backtracking: drop spaces/tabs, then a fixed pattern with no \s or nested optionals.
var TABLE_DELIM = /^\|?:?-+:?(?:\|:?-+:?)*\|?$/;
function isTableStart(lines, i, budget) {
  const head = lines[i], delim = lines[i + 1];
  if (delim === void 0 || head.length > TABLE_MAX_LINE || delim.length > TABLE_MAX_LINE || head.indexOf("|") < 0 || delim.indexOf("|") < 0) return false;
  if (!TABLE_DELIM.test(delim.replace(/[ \t]/g, ""))) return false;
  const n = splitRow(head).length;
  return n <= TABLE_MAX_COLS && n <= budget.cells && n === splitRow(delim).length;
}
function renderTable(lines, i, inline_, budget) {
  const head = splitRow(lines[i]);
  const align = splitRow(lines[i + 1]).map((d) => d.startsWith(":") && d.endsWith(":") ? "center" : d.endsWith(":") ? "right" : d.startsWith(":") ? "left" : "");
  const rows = [];
  let j = i + 2;
  // GFM: short rows are padded, extra cells are dropped (they cannot be addressed by a header).
  // A body row is any following non-blank line with a pipe; the table also ends when the cell budget is used up
  // (the rest of the document continues as normal paragraphs).
  for (; j < lines.length && lines[j].trim() !== "" && lines[j].indexOf("|") >= 0 && lines[j].length <= TABLE_MAX_LINE && (rows.length + 2) * head.length <= budget.cells; j++) rows.push(splitRow(lines[j]));
  budget.cells -= (rows.length + 1) * head.length;
  // Width hint per column from the longest cell's visible text (markup characters excluded), so prose columns
  // keep a readable minimum width on phones instead of collapsing to a word per line. Classes only (CSP: no inline styles).
  // Width hint uses the longest visible line of a cell (a <br> starts a new line).
  const plain = (c) => Math.max(0, ...cellSegments(c ?? "").map((x) => x.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "").length));
  const width = head.map((h, k) => { let w = plain(h); for (const r of rows) w = Math.max(w, plain(r[k])); return w; });
  const cls = (k) => {
    const c = [align[k] && `al-${align[k]}`, width[k] > 40 ? "w-long" : width[k] > 16 ? "w-mid" : ""].filter(Boolean).join(" ");
    return c ? ` class="${c}"` : "";
  };
  const out = [`<table><thead><tr>${head.map((c, k) => `<th scope="col"${cls(k)}>${renderCell(c, inline_)}</th>`).join("")}</tr></thead>`];
  if (rows.length) out.push(`<tbody>${rows.map((r) => `<tr>${head.map((_, k) => `<td${cls(k)}>${renderCell(r[k] ?? "", inline_)}</td>`).join("")}</tr>`).join("")}</tbody>`);
  out.push("</table>");
  return { html: out.join(""), next: j };
}
// Block patterns are anchored, single-pass and free of nested quantifiers over the same characters.
var THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
// Setext h2: a "---" line (3+ dashes, no inner spaces) directly under paragraph text turns that paragraph into an <h2>.
var SETEXT_H2 = /^ {0,3}-{3,}[ \t]*$/;
var LIST_ITEM = /^([ \t]*)(?:([-*])|(\d{1,9})\.)[ \t]+(.*)$/;
var TASK = /^\[([ xX])\](?:[ \t]+|$)/;
var BLOCKQUOTE = /^ {0,3}> ?/;
// Quote contents are parsed as blocks again; beyond this depth a ">" line is plain text (bounded work and output).
var QUOTE_MAX_DEPTH = 8;
// Nesting deeper than this continues at the deepest level (bounded output and no deep recursion in the browser).
var LIST_MAX_DEPTH = 16;
// A nested list starts when an item is indented at least 2 spaces more than its parent's marker.
var LIST_NEST_INDENT = 2;
// Indentation width of a list marker: a tab advances to the next multiple of 4 (GFM tab stops).
function indentWidth(lead) {
  let w = 0;
  for (const c of lead) w = c === "\t" ? w + 4 - (w % 4) : w + 1;
  return w;
}
// Diagram fences (docs/diagrams.md). A fenced block whose info string's first word is "mermaid" (any case) is still
// rendered as escaped source, exactly like any other code block, but marked with data-diagram so the browser can draw
// it. The marker is a fixed value chosen here; the info string itself is never copied into the output. Every other fence
// keeps its exact <pre><code> output. Without the browser renderer (or on error) the source stays.
var DIAGRAM_LANGS = { mermaid: "mermaid" };
function fenceLang(line) {
  const word = line.slice(3).trim().split(/[\s{]/)[0].toLowerCase();
  return Object.prototype.hasOwnProperty.call(DIAGRAM_LANGS, word) ? DIAGRAM_LANGS[word] : null;
}
function renderMarkdown(src, image) {
  // Source NULs would collide with inline()'s placeholders; they are replaced once here, for every block including fences.
  const lines = src.replace(/\0/g, "\uFFFD").replace(/\r\n?/g, "\n").split("\n");
  return renderBlocks(lines, { inline_: (s) => inline(s, image), tableBudget: { cells: TABLE_MAX_CELLS } }, 0);
}
function renderBlocks(lines, ctx, depth) {
  const { inline_, tableBudget } = ctx;
  // Entries are HTML strings, or list items ({ task, lines, close }) rendered at the end so continuation lines can join them.
  const out2 = [];
  const lists = [];
  let para = [];
  const flush = () => {
    if (para.length) out2.push(`<p>${inline_(para.join(" "))}</p>`);
    para = [];
  };
  const closeItem = () => {
    const last = out2[out2.length - 1];
    if (typeof last === "string") out2[out2.length - 1] = last + "</li>";
    else last.close = true;
  };
  const closeList = () => {
    closeItem();
    out2.push(`</${lists.pop().kind}>`);
  };
  const closeLists = () => {
    while (lists.length) closeList();
  };
  const openList = (kind, indent, start) => {
    out2.push(kind === "ol" && start !== 1 ? `<ol start="${start}">` : `<${kind}>`);
    lists.push({ kind, indent, item: null });
  };
  const listItem = (m) => {
    const indent = indentWidth(m[1]), kind = m[2] ? "ul" : "ol", start = m[3] ? Number(m[3]) : 1;
    while (lists.length > 1 && indent < lists[lists.length - 1].indent) closeList();
    const top = lists[lists.length - 1];
    if (!top) openList(kind, indent, start);
    else if (indent >= top.indent + LIST_NEST_INDENT && lists.length < LIST_MAX_DEPTH) openList(kind, indent, start);
    else if (top.kind === kind) closeItem();
    else { closeList(); openList(kind, top.indent, start); }
    const t = TASK.exec(m[4]);
    const item = { task: t ? t[1] : null, lines: [t ? m[4].slice(t[0].length) : m[4]], close: false };
    lists[lists.length - 1].item = item;
    out2.push(item);
  };
  const renderItem = (it) => {
    const box = it.task === null ? "" : it.task === " " ? '<input type="checkbox" disabled> ' : '<input type="checkbox" disabled checked> ';
    return `<li${it.task === null ? "" : ' class="task"'}>${box}${inline_(it.lines.join(" "))}${it.close ? "</li>" : ""}`;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flush();
      closeLists();
      const code = [], lang = fenceLang(line);
      while (++i < lines.length && !/^```/.test(lines[i])) code.push(lines[i]);
      out2.push(lang ? `<pre data-diagram="${lang}"><code>${esc2(code.join("\n"))}</code></pre>` : `<pre><code>${esc2(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (isTableStart(lines, i, tableBudget)) {
      flush();
      closeLists();
      const t = renderTable(lines, i, inline_, tableBudget);
      out2.push(t.html);
      i = t.next - 1;
      continue;
    }
    let m;
    if (para.length && SETEXT_H2.test(line)) {
      out2.push(`<h2>${inline_(para.join(" "))}</h2>`);
      para = [];
    } else if (THEMATIC_BREAK.test(line)) {
      flush();
      closeLists();
      out2.push("<hr>");
    } else if (m = /^(#{1,6})\s+(.*)$/.exec(line)) {
      flush();
      closeLists();
      out2.push(`<h${m[1].length}>${inline_(m[2])}</h${m[1].length}>`);
    } else if (m = LIST_ITEM.exec(line)) {
      flush();
      listItem(m);
    } else if (line.trim() === "") {
      flush();
    } else if (lists.length && /^[ \t]/.test(line)) {
      lists[lists.length - 1].item.lines.push(line.trim());
    } else if (depth < QUOTE_MAX_DEPTH && BLOCKQUOTE.test(line)) {
      flush();
      closeLists();
      const inner = [];
      for (; i < lines.length && BLOCKQUOTE.test(lines[i]); i++) inner.push(lines[i].replace(BLOCKQUOTE, ""));
      i--;
      out2.push(`<blockquote>${renderBlocks(inner, ctx, depth + 1)}</blockquote>`);
    } else {
      closeLists();
      para.push(line);
    }
  }
  flush();
  closeLists();
  return out2.map((e) => typeof e === "string" ? e : renderItem(e)).join("\n");
}

export { imageRefs, renderMarkdown };
