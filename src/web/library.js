// Library shortcuts reuse the signed-in Home list. Never persist a second project index.
function recentProjects(rows) {
  var latest = new Map();
  rows.forEach(function (a) {
    var old = latest.get(a.pid);
    if (!old || old.updated_at < a.updated_at) latest.set(a.pid, a);
  });
  return HOME.order(Array.from(latest.values()), "newest").slice(0, 5);
}
var shortcutOwner = null, shortcuts = [];
function libraryLinks(rows) {
  var old = document.querySelector(".library-links");
  if (old) old.remove();
  if (!S.me || S.offline || shortcutOwner !== S.me.id) {
    shortcuts = []; shortcutOwner = null;
    if (!S.me || S.offline) return;
  }
  if (!shortcutOwner && !rows) {
    var cached = HOME.cacheRead(S.me.id);
    if (cached) rows = cached.rows;
  }
  if (rows) {
    shortcutOwner = S.me.id;
    shortcuts = recentProjects(rows).map(function (a) { return { pid: a.pid, project_title: a.project_title }; });
  }
  var links = h("div", { class: "library-links", role: "group", "aria-label": "Library shortcuts" });
  links.append(searchEntry());
  var projects = shortcuts;
  if (projects.length) links.append(h("div", { class: "eyebrow", text: "Recent projects" }));
  projects.forEach(function (a) {
    var href = "#/p/" + enc(a.pid);
    links.append(h("a", { href: href, title: a.project_title, "aria-current": location.hash === href || location.hash.startsWith(href + "/") ? "location" : null },
      icon("folder"), h("span", { text: a.project_title })));
  });
  navEl.insertBefore(links, navEl.querySelector("[data-nav=connections]"));
}

function editTime(value) {
  var ms = Date.parse(value);
  if (!Number.isFinite(ms)) return h("span", { class: "edited", text: "Time unavailable" });
  var minutes = Math.floor((Date.now() - ms) / 60000);
  var date = new Date(ms);
  var label = minutes < 1 ? "Just now" : minutes < 60 ? minutes + " min ago" :
    minutes < 1440 ? Math.floor(minutes / 60) + " hr ago" :
    date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  return h("time", { class: "edited", dateTime: value, title: fmtDate(value), "aria-label": fmtDate(value), text: label });
}
function trackEditTimes(list) {
  var timer = setInterval(function () {
    if (!document.hidden) list.querySelectorAll("time.edited").forEach(function (el) {
      el.textContent = editTime(el.dateTime).textContent;
    });
  }, 60000);
  S.cleanups.push(function () { clearInterval(timer); });
}

// Use the existing project forms for creation, uploads, templates and conflict handling.
function newLibraryItem() {
  var project = h("select", { id: "destination" });
  var actions = h("div", { class: "create-actions", hidden: true });
  var note = h("p", { role: "status", class: "muted", text: "Loading projects…" });
  var heading = h("h2", { id: "new-heading", tabIndex: -1, autofocus: true, text: "Add to your library" });
  var retry = h("button", { type: "button", hidden: true, onclick: load }, "Try again");
  var dialog = h("dialog", { class: "library-new", "aria-labelledby": "new-heading" },
    heading, note, retry, actions,
    h("div", { class: "row" }, h("a", { href: "#/projects/new", onclick: function () { dialog.close(); } }, icon("folder"), "New project"),
      h("span", { class: "spacer" }), h("button", { type: "button", class: "secondary", onclick: function () { dialog.close(); } }, "Cancel")));
  function choose(action) {
    if (!project.value) return;
    dialog.close();
    location.hash = "#/p/" + enc(project.value) + "/" + action;
  }
  var doc = h("button", { type: "button", onclick: function () { choose("new"); } }, icon("doc"), "New document");
  var upload = h("button", { type: "button", class: "secondary", onclick: function () { choose("upload"); } }, icon("upload"), "Upload file");
  function update() { doc.disabled = upload.disabled = !project.value; }
  project.addEventListener("change", update);
  actions.append(h("label", { htmlFor: "destination", text: "Save in project" }), project, doc, upload);
  app.append(dialog);
  dialog.addEventListener("close", function () { dialog.remove(); });
  dialog.showModal();
  load();
  async function load() {
    heading.focus();
    retry.hidden = true; note.textContent = "Loading projects…";
    try {
      var r = await api("GET", "/api/projects");
      if (!dialog.open || !dialog.isConnected) return;
      if (!r.projects.length) { note.textContent = "Create a project first. Each project keeps its files and agent access together."; return; }
      var counts = new Map();
      r.projects.forEach(function (p) { counts.set(p.title, (counts.get(p.title) || 0) + 1); });
      if (r.projects.length > 1) project.append(h("option", { value: "", text: "Choose a project" }));
      r.projects.forEach(function (p) {
        project.append(h("option", { value: p.id, text: counts.get(p.title) > 1 ? p.title + " (" + p.id + ")" : p.title }));
      });
      update(); note.hidden = true; actions.hidden = false;
    } catch (e) { note.textContent = "Projects couldn’t load."; retry.hidden = false; }
  }
}
