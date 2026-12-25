// Diagram renderer (docs/diagrams.md). Appended by build-diagrams.mjs after the pinned Mermaid bundle
// (node_modules/mermaid/dist/mermaid.min.js, which defines self.mermaid) and served as one same-origin, hash-named
// script that the app starts as a dedicated Web Worker. It has no DOM and no network use of its own: it receives
// { id, source, theme } and answers { id, ok, svg, width, height, type } or { id, ok: false, code, message }.
// The app shows the SVG text as an <img> from a blob: URL, so nothing in it can run or load anything.
(function () {
  "use strict";
  var M = self.mermaid, current = null;
  // App palettes (src/web/app.css). The base theme supplies every colour not listed here (pie slices, gantt, etc.).
  var PALETTES = {
    light: {
      background: "#ffffff", mainBkg: "#eef3fe", primaryColor: "#eef3fe", nodeBorder: "#7c9fe8", primaryBorderColor: "#7c9fe8",
      nodeTextColor: "#18181b", primaryTextColor: "#18181b", textColor: "#18181b", titleColor: "#18181b",
      lineColor: "#52525b", signalColor: "#3f3f46", edgeLabelBackground: "#ffffff",
      clusterBkg: "#f6f6f8", clusterBorder: "#d4d4d8", actorBkg: "#eef3fe",
      noteBkgColor: "#fff8e6", noteBorderColor: "#efd28a", noteTextColor: "#18181b"
    },
    dark: {
      background: "#111114", mainBkg: "#18223a", primaryColor: "#18223a", nodeBorder: "#4f7fc9", primaryBorderColor: "#4f7fc9",
      nodeTextColor: "#ececef", primaryTextColor: "#ececef", textColor: "#ececef", titleColor: "#ececef",
      lineColor: "#a1a1aa", signalColor: "#d4d4d8", edgeLabelBackground: "#111114",
      clusterBkg: "#18181b", clusterBorder: "#2e2e36", actorBkg: "#18223a",
      noteBkgColor: "#2a2412", noteBorderColor: "#8a6d1f", noteTextColor: "#ececef"
    }
  };
  function setTheme(t) {
    if (current === t) return;
    // strict: no HTML labels, no click callbacks, javascript: links dropped. A diagram's own front matter or %%{init}%%
    // theme still applies to that diagram (the author's choice).
    M.initialize({ startOnLoad: false, securityLevel: "strict", theme: t === "dark" ? "dark" : "default", themeVariables: PALETTES[t] });
    current = t;
  }
  // Mermaid sizes the root <svg> as width="100%" (for inline use), or with numbers when a diagram sets
  // useMaxWidth: false. As an image it needs its own size, or the browser falls back to 300x150: replace whatever root
  // width/height there is (never add a second one, which would make the XML invalid) with the laid-out size.
  function sized(svg, w, h) {
    var end = svg.indexOf(">");
    if (end < 0 || !(w > 0) || !(h > 0)) return svg;
    var head = svg.slice(0, end).replace(/\s(?:width|height)\s*=\s*("[^"]*"|'[^']*')/g, "");
    return head + ' width="' + w + '" height="' + h + '"' + svg.slice(end);
  }
  function size(r) {
    if (r.width > 0 && r.height > 0) return [r.width, r.height];
    var m = /viewBox="[-\d.]+ [-\d.]+ ([\d.]+) ([\d.]+)"/.exec(r.svg.slice(0, 2000));
    return m ? [Number(m[1]), Number(m[2])] : [0, 0];
  }
  self.onmessage = function (e) {
    var d = e.data || {}, id = d.id;
    Promise.resolve().then(function () {
      setTheme(d.theme === "dark" ? "dark" : "light");
      return M.render("al-diagram-" + (Number(id) || 0), String(d.source || ""));
    }).then(function (r) {
      var s = size(r);
      self.postMessage({ id: id, ok: true, svg: sized(r.svg, s[0], s[1]), width: s[0], height: s[1], type: String(r.diagramType || "") });
    }, function (err) {
      self.postMessage({ id: id, ok: false, code: String((err && err.code) || "ERROR"), message: String((err && err.message) || err).slice(0, 2000) });
    });
  };
})();
