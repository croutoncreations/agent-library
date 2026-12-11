var pendingSearch = "";
function searchEntry(home) {
  if (!home) return h("a", { href: "#/search", "aria-current": location.hash === "#/search" ? "location" : null, onclick: function(e) {
    var input = document.querySelector(".library-search:not([hidden]) input, #global-search-query");
    if (input && !e.ctrlKey && !e.metaKey && !e.shiftKey) { e.preventDefault(); input.focus(); input.select(); }
  } }, icon("search"), "Search library");
  var submit = h("button", { type: "submit", "aria-label": "Open search" }, icon("search"));
  var query = h("input", { type: "search", maxLength: 200, placeholder: "Search library", "aria-label": "Search library", "aria-keyshortcuts": "Meta+K Control+K" });
  var form = h("form", { class: "library-search", role: "search", hidden: true, onsubmit: function (e) {
    e.preventDefault();
    pendingSearch = query.value.trim();
    location.hash = "#/search";
  } }, submit, query, h("kbd", { "aria-hidden": "true", text: /Mac/.test(navigator.platform) ? "⌘ K" : "Ctrl K" }));
  api("GET", "/api/search/status").then(function (r) { form.hidden = !r.ready; }).catch(function () {
    form.hidden = false; query.placeholder = "Search library";
  });
  return form;
}
document.addEventListener("keydown", function (e) {
  if (!S.me || S.offline || e.defaultPrevented || e.altKey || e.shiftKey || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k") return;
  if (document.querySelector('dialog[open], [aria-modal="true"]') || e.target.isContentEditable || e.target.closest('textarea, select, input, .cm-editor, .ed-host, form')) return;
  var input = document.querySelector(".library-search:not([hidden]) input, #global-search-query");
  if (input) { e.preventDefault(); input.focus(); input.select(); return; }
  // Never abandon a form, a picked upload, an editor or an unsaved draft.
  if (Array.from(app.querySelectorAll("form, input[type=file], .cm-editor, .ed-host, textarea")).some(function (el) { return el.getClientRects().length; })) return;
  if (document.querySelector('.library-links a[href="#/search"]')) { e.preventDefault(); location.hash = "#/search"; }
});
// ---------- global ranked search ----------
async function viewSearch() {
  var initial = pendingSearch; pendingSearch = "";
  var alive = true, seq = 0, cursor = null, active = null;
  S.cleanups.push(function () { alive = false; seq++; });
  shell([{t:"Home",href:"#/"},{t:"Search"}], h("p", {role:"status",text:"Checking search availability…"}));
  try {
    var availability = await api("GET", "/api/search/status");
    if (!alive) return;
    if (!availability.ready) {
      shell([{t:"Home",href:"#/"},{t:"Search"}], stateBox("", "search", "Search is being prepared", "An administrator needs to finish indexing existing documents. Refresh after indexing is complete."));
      return;
    }
  } catch(e) { if (alive) shell([{t:"Search"}], stateBox("error", "alert", "Search unavailable", "Refresh to check again.")); return; }

  var query = h("input", { type: "search", name: "query", required: true, maxLength: 200, placeholder: "Search titles and stored text", "aria-label": "Search library", class: "grow" });
  var project = h("select", { name: "project", "aria-label": "Project filter" }, h("option", { value: "", text: "All projects" }));
  var submit = h("button", { type: "submit" }, icon("search"), "Search");
  var status = h("p", { role: "status", "aria-live": "polite", class: "muted" });
  var list = h("ol", { class: "search-results", "aria-label": "Search results" });
  var more = h("button", { type: "button", class: "secondary", hidden: true, onclick: function () { load(true); } }, "More results");
  var form = h("form", { class: "search-form card", role: "search", onsubmit: function (e) { e.preventDefault(); load(false); } },
    h("label", { class: "sr", htmlFor: "global-search-query", text: "Search library" }), query,
    h("label", { class: "small muted", htmlFor: "global-search-project", text: "Project" }), project, submit);
  query.id = "global-search-query"; project.id = "global-search-project";
  project.addEventListener("change", function () { if (query.value.trim()) load(false); });
  function highlight(text, words) {
    var fragment = document.createDocumentFragment(), terms = words.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) || [];
    if (!terms.length) { fragment.append(document.createTextNode(text)); return fragment; }
    var re = new RegExp("(" + terms.join("|") + ")", "giu"), last = 0, match;
    while ((match = re.exec(text))) { fragment.append(document.createTextNode(text.slice(last, match.index)), h("mark", { text: match[0] })); last = match.index + match[0].length; }
    fragment.append(document.createTextNode(text.slice(last))); return fragment;
  }
  async function load(append) {
    var my = ++seq, requested = append ? active : { query: query.value.trim(), project: project.value };
    if (!requested || !requested.query) return;
    if (!append) { active = requested; cursor = null; list.replaceChildren(); }
    more.hidden = true; submit.disabled = true; list.setAttribute("aria-busy", "true"); status.textContent = "Searching…";
    var params = new URLSearchParams({ query: requested.query });
    if (requested.project) params.set("project_ids", requested.project);
    if (append && cursor) params.set("cursor", cursor);
    try {
      var result = await api("GET", "/api/search?" + params);
      if (!alive || my !== seq) return;
      result.results.forEach(function (r) {
        list.append(h("li", { class: "card search-hit" },
          h("a", { class: "search-title", href: r.preview_url || r.web_url || "/p/" + enc(r.project_id) + "/a/" + enc(r.artifact_id) + "/preview?v=" + r.revision }, highlight(r.title, requested.query)),
          h("p", { class: "meta", text: r.project_title + " · " + kindLabel(r) + " · Version " + r.revision + " · " + fmtDate(r.updated_at) }),
          h("p", { class: "search-snippet" }, highlight(r.snippet, requested.query)),
          !r.indexed_body ? h("p", { class: "muted small", text: "Title match only · No indexed body" }) : null));
      });
      cursor = result.next_cursor; more.hidden = !result.has_more;
      status.textContent = list.children.length ? list.children.length + " results shown" + (result.has_more ? " · More available" : "") : "No matches. Try fewer words or choose another project.";
    } catch (e) {
      if (!alive || my !== seq) return;
      status.textContent = "Search couldn't load. " + (e.message || "Try again.");
      if (append) more.hidden = false;
    } finally { if (alive && my === seq) { submit.disabled = false; list.removeAttribute("aria-busy"); } }
  }
  shell([{ t: "Home", href: "#/" }, { t: "Search" }], pageHead("Search library", { sub: "Search titles and text across projects. Results include all the words you enter." }), form, status, list, more);
  query.focus();
  if (initial) { query.value = initial; load(false); }
  try {
    var projects = await api("GET", "/api/projects");
    if (!alive) return;
    projects.projects.forEach(function (p) { project.append(h("option", { value: p.id, text: p.title })); });
  } catch (e) { if (alive) status.textContent = "Project filters couldn't load. Search all projects or refresh to retry."; }

}
