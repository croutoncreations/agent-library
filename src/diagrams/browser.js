// ---------- diagrams (docs/diagrams.md; src/diagrams/*, integrated by build-diagrams.mjs)
// The server marks mermaid code fences as <pre data-diagram="mermaid"> (escaped source). Here each one is drawn by the
// diagram worker (DIAGRAM_URL: pinned Mermaid plus src/diagrams/worker.js, started once per page, only when a
// document has a diagram) and shown as an <img> of the returned SVG through a blob: URL. An image can't run script or
// load anything, so the app CSP stays as it is. The SVG has no background of its own: the document shows through,
// and the palette follows the device colour scheme (redrawn when it changes). On any failure the source stays.
var DG = { worker: null, seq: 0, queue: [], busy: null, cache: new Map(), mq: null };
var DG_MAX_PER_ROOT = 50, DG_CACHE = 200, DG_TIMEOUT_MS = 20000;
function dgTheme() { return window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"; }
// One job at a time: each diagram gets its own time limit (counted from when the worker starts it), and a job for a
// page the reader has left is dropped before it starts (dgCancel, from the view's cleanups).
function dgFail(job, message, code) { var err = new Error(message); err.code = code || "ERROR"; job.reject(err); }
function dgStop(message) {
  if (DG.worker) { try { DG.worker.terminate(); } catch (e) {} }
  DG.worker = null;
  var job = DG.busy; DG.busy = null;
  if (job) { clearTimeout(job.timer); dgFail(job, message); }
}
function dgNext() {
  if (DG.busy || !DG.queue.length) return;
  var job = DG.queue.shift(), w;
  try { w = dgWorker(); } catch (e) { dgFail(job, e.message); dgNext(); return; }
  DG.busy = job;
  job.timer = setTimeout(function () { dgStop("The diagram took too long to draw"); dgNext(); }, job.limit);
  w.postMessage({ id: job.id, source: job.source, theme: job.theme });
}
function dgWorker() {
  if (DG.worker) return DG.worker;
  if (typeof Worker !== "function") throw new Error("This browser can't draw diagrams");
  var w = new Worker(DIAGRAM_URL);
  w.onmessage = function (e) {
    var d = e.data || {}, job = DG.busy;
    if (!job || d.id !== job.id) return;
    DG.busy = null; clearTimeout(job.timer);
    if (d.ok) job.resolve(d); else dgFail(job, d.message || "Diagram error", d.code);
    dgNext();
  };
  // Script missing (offline before it was ever loaded, a deploy in between) or crashed. The first job also waits for
  // the script to download, so its limit is longer; a load failure fails the job at once.
  w.onerror = function (e) { if (e && e.preventDefault) e.preventDefault(); dgStop("The diagram renderer couldn't be loaded"); dgNext(); };
  DG.worker = w;
  return w;
}
// Drop queued jobs that no longer have a figure waiting for them (figs released). A job shared by a figure that is
// still waiting (same source and scheme, from the cache) keeps running.
function dgCancel(figs) {
  figs.forEach(function (f) { DG.queue.forEach(function (job) { job.figs = job.figs.filter(function (x) { return x !== f; }); }); });
  var keep = [];
  DG.queue.forEach(function (job) {
    if (job.figs.length) { keep.push(job); return; }
    // Forget it now, not in a later microtask: figures created in the same pass must start a fresh job.
    if (DG.cache.get(job.key) === job.promise) DG.cache.delete(job.key);
    job.promise.job = null;
    dgFail(job, "cancelled", "CANCELLED");
  });
  DG.queue = keep;
}
// Resolves { svg, width, height, type } for this source and theme. Results (SVG text, not URLs) are cached, most
// recent DG_CACHE; failures are not cached, so they are retried next time.
function dgRender(source, theme, fig) {
  var key = theme + "\n" + source, hit = DG.cache.get(key);
  if (hit) {
    DG.cache.delete(key); DG.cache.set(key, hit);
    if (hit.job && hit.job.figs.indexOf(fig) < 0) hit.job.figs.push(fig);
    return hit;
  }
  var job = { id: ++DG.seq, key: key, source: source, theme: theme, figs: [fig], limit: DG.worker ? DG_TIMEOUT_MS : DG_TIMEOUT_MS * 3 };
  var p = new Promise(function (resolve, reject) { job.resolve = resolve; job.reject = reject; });
  p.job = job; job.promise = p;
  DG.queue.push(job); dgNext();
  p.then(function () { p.job = null; }, function () { p.job = null; });
  p.catch(function () { if (DG.cache.get(key) === p) DG.cache.delete(key); });
  DG.cache.set(key, p);
  while (DG.cache.size > DG_CACHE) DG.cache.delete(DG.cache.keys().next().value);
  return p;
}
// Defence in depth: Mermaid's strict mode already emits none of this, and the SVG is only shown as an image, but a
// reader can open an image in its own tab. The SVG is parsed (never inserted into the page) and only plain drawing is
// kept: no script, foreignObject, embedded documents, <style> (could @import), animation that sets attributes, event
// handlers, or links/references other than in-document "#id" fragments and http(s)/mailto links. Unparsable SVG fails.
var DG_DROP = { script: 1, foreignobject: 1, iframe: 1, object: 1, embed: 1, style: 1, set: 1, animate: 1, animatemotion: 1, animatetransform: 1, handler: 1, listener: 1 };
// A parsed document shares the page's CSP, which forbids inline styles: Mermaid's style attributes (its colour
// variables) are renamed inside start tags while parsing, checked like every other attribute, then named back.
function dgTags(svg, from, to) {
  var re = new RegExp("(\\s)" + from + "=", "g");
  return svg.replace(/<[A-Za-z][^<>]*>/g, function (tag) { return tag.replace(re, "$1" + to + "="); });
}
function dgClean(svg) {
  var doc = new DOMParser().parseFromString(dgTags(svg, "style", "data-al-style"), "image/svg+xml"), root = doc.documentElement;
  if (!root || root.localName !== "svg" || doc.getElementsByTagName("parsererror").length) throw new Error("The diagram couldn't be read");
  Array.prototype.slice.call(root.getElementsByTagName("*")).concat([root]).forEach(function (el) {
    if (DG_DROP[el.localName.toLowerCase()]) { if (el !== root && el.parentNode) el.parentNode.removeChild(el); return; }
    Array.prototype.slice.call(el.attributes).forEach(function (at) {
      var n = at.name.toLowerCase(), v = at.value.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
      if (n.slice(0, 2) === "on") el.removeAttribute(at.name);
      else if ((n === "href" || n === "xlink:href" || n === "src") && !(v.charAt(0) === "#" || /^(https?:|mailto:)/.test(v))) el.removeAttribute(at.name);
      else if (/url\(\s*['"]?(?!#)/i.test(at.value) || /javascript:|@import|expression\(/i.test(v)) el.removeAttribute(at.name);
    });
  });
  return dgTags(new XMLSerializer().serializeToString(root), "data-al-style", "style");
}
function dgSetUrl(fig, url) {
  if (fig.dgUrl) URL.revokeObjectURL(fig.dgUrl);
  fig.dgUrl = url;
}
// Accessible name: the diagram's own accTitle (its <title>) if it has one, else its type.
function dgLabel(d) {
  var m = /<title[^>]*>([^<]{1,300})<\/title>/.exec(d.svg.slice(0, 4000));
  var t = m ? new DOMParser().parseFromString("<p>" + m[1], "text/html").body.textContent.trim() : "";
  var kind = (d.type || "").replace(/[^A-Za-z0-9 -]/g, "").trim();
  return t ? "Diagram: " + t : "Diagram" + (kind ? " (" + kind + ")" : "");
}
function dgDraw(fig) {
  var source = fig.dgSource, theme = dgTheme(), token = {};
  fig.dgToken = token; fig.dgTheme = theme;
  // A redraw (scheme change) keeps the current picture until the new one is ready.
  if (fig.dataset.state !== "ok") { fig.dataset.state = "loading"; fig.dgStatus.textContent = "Drawing diagram…"; fig.dgStatus.hidden = false; fig.dgError.hidden = true; dgShow(fig); }
  dgRender(source, theme, fig).then(function (d) {
    if (fig.dgToken !== token) return;
    var img = fig.dgImg;
    var clean;
    try { clean = dgClean(d.svg); } catch (e) { return dgFailed(fig, e); }
    dgSetUrl(fig, URL.createObjectURL(new Blob([clean], { type: "image/svg+xml" })));
    img.alt = dgLabel(d); img.width = Math.round(d.width); img.height = Math.round(d.height);
    // Very wide diagrams keep at least 60% of their size and scroll sideways instead of shrinking to unreadable text.
    img.style.minWidth = Math.round(Math.min(d.width * 0.6, 900)) + "px";
    img.src = fig.dgUrl;
    fig.dataset.state = "ok"; fig.dgStatus.hidden = true; fig.dgError.hidden = true;
    fig.dgToggle.hidden = false; fig.dgFull.hidden = false;
    dgShow(fig, fig.dgShowing || "diagram");
  }, function (err) {
    if (fig.dgToken !== token || (err && err.code === "CANCELLED")) return;
    dgFailed(fig, err);
  });
}
function dgFailed(fig, err) {
  dgSetUrl(fig, null); fig.dgImg.removeAttribute("src");
  fig.dataset.state = "error"; fig.dgStatus.hidden = true;
  fig.dgError.replaceChildren(h("strong", { text: "Diagram couldn't be drawn. " }), h("span", { text: "Showing its source." }),
    h("pre", { class: "diagram-msg", text: String(err && err.message || err) }));
  fig.dgError.hidden = false; fig.dgToggle.hidden = true; fig.dgFull.hidden = true;
  dgShow(fig);
}
// States: loading (status line only), ok (diagram or source, by the toggle), error (message and source).
function dgShow(fig, which) {
  var state = fig.dataset.state;
  if (state === "ok") fig.dgShowing = which;
  var src = state === "error" || (state === "ok" && which === "source");
  fig.dgView.hidden = state !== "ok" || src;
  fig.dgCode.hidden = !src;
  fig.dgToggle.textContent = src ? "Show diagram" : "Show source";
}
function dgFullSize(fig) {
  var img = fig.dgImg;
  if (img.src) openGallery([{ src: img.src, title: img.alt || "Diagram", type: "image", cls: "diagram-full", download: "diagram.svg", noOpen: true }], 0);
}
// Called with every enhanced preview (after enhanceCodeBlocks): wraps each marked block in a figure and draws it.
function enhanceDiagrams(root) {
  // A preview that is refreshed in place (the editor's Preview tab, a new revision) replaces its content: release the
  // previous pass's figures first, so their images are freed and their queued diagrams don't run ahead of these.
  if (root.dgRelease) { root.dgRelease(); root.dgRelease = null; }
  var pres = root.querySelectorAll("pre[data-diagram]"), n = 0, figs = [];
  Array.prototype.forEach.call(pres, function (pre) {
    if (pre.closest("figure.diagram") || n >= DG_MAX_PER_ROOT) return;
    if (pre.getAttribute("data-diagram") !== "mermaid") return;
    n++;
    var block = pre.parentNode && pre.parentNode.classList && pre.parentNode.classList.contains("code-block") ? pre.parentNode : pre;
    var fig = h("figure", { class: "diagram" });
    fig.dgSource = pre.textContent;
    fig.dgStatus = h("p", { class: "diagram-status muted small", role: "status" });
    fig.dgError = h("div", { class: "diagram-error banner", hidden: true });
    fig.dgImg = h("img", { class: "diagram-img", decoding: "async", tabIndex: 0, title: "View full size", role: "button",
      onclick: function () { dgFullSize(fig); },
      onkeydown: function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); dgFullSize(fig); } } });
    fig.dgView = h("div", { class: "diagram-view", hidden: true }, fig.dgImg);
    fig.dgToggle = h("button", { type: "button", class: "secondary small diagram-toggle", hidden: true,
      onclick: function () { dgShow(fig, fig.dgShowing === "source" ? "diagram" : "source"); } }, "Show source");
    fig.dgFull = iconButton("expand", "View diagram full size", function () { dgFullSize(fig); }, { class: "icon diagram-full-btn", hidden: true });
    block.parentNode.insertBefore(fig, block);
    fig.dgCode = block;
    fig.append(h("div", { class: "diagram-tools" }, fig.dgToggle, fig.dgFull), fig.dgStatus, fig.dgView, block, fig.dgError);
    figs.push(fig);
    dgDraw(fig);
  });
  // Leaving the view: drop its queued diagrams and release its images.
  if (figs.length) {
    var released = false, release = function () {
      if (released) return; released = true;
      dgCancel(figs); figs.forEach(function (f) { f.dgToken = null; dgSetUrl(f, null); });
      var k = S.cleanups.indexOf(release); if (k >= 0) S.cleanups.splice(k, 1);
    };
    root.dgRelease = release; S.cleanups.push(release);
  }
  if (n && !DG.mq && window.matchMedia) {
    // One listener for the page: redraw every diagram on screen in the new scheme (cached per scheme).
    DG.mq = matchMedia("(prefers-color-scheme: dark)");
    var redraw = function () { document.querySelectorAll("figure.diagram").forEach(function (f) { if (f.dgTheme !== dgTheme()) dgDraw(f); }); };
    if (DG.mq.addEventListener) DG.mq.addEventListener("change", redraw); else if (DG.mq.addListener) DG.mq.addListener(redraw);
  }
}
// Saving a document for offline reading also fetches the diagram renderer into the browser cache (it is immutable),
// so saved copies keep their diagrams. Best effort.
function dgWarm(html) {
  if (!/<pre data-diagram=/.test(html || "")) return;
  fetch(DIAGRAM_URL, { credentials: "same-origin" }).then(function (r) { return r.ok ? r.blob() : null; }).catch(function () {});
}
