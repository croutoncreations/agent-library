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
  if (rows) {
    shortcutOwner = S.me.id;
    shortcuts = recentProjects(rows).map(function (a) { return { pid: a.pid, project_title: a.project_title }; });
  }
  var links = h("nav", { class: "library-links", "aria-label": "Library shortcuts" });
  if (location.hash !== "#/search" && !app.querySelector(".library-bar")) {
    links.append(searchEntry());
  }
  var projects = shortcuts;
  if (projects.length) links.append(h("div", { class: "eyebrow", text: "Recent projects" }));
  projects.forEach(function (a) {
    var href = "#/p/" + enc(a.pid);
    links.append(h("a", { href: href, title: a.project_title, "aria-current": location.hash === href ? "page" : null },
      icon("folder"), h("span", { text: a.project_title })));
  });
  navEl.after(links);
}

function editTime(value) {
  var ms = Date.parse(value);
  if (!Number.isFinite(ms)) return h("span", { class: "edited", text: "Time unavailable" });
  var minutes = Math.floor((Date.now() - ms) / 60000);
  var date = new Date(ms);
  var label = minutes < 1 ? "Just now" : minutes < 60 ? minutes + " min ago" :
    minutes < 1440 ? Math.floor(minutes / 60) + " hr ago" :
    date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  return h("time", { class: "edited", dateTime: value, title: fmtDate(value), text: label });
}

// Use the existing project forms for creation, uploads, templates and conflict handling.
function newLibraryItem() {
  var project = h("select", { id: "destination" });
  var actions = h("div", { class: "create-actions", hidden: true });
  var note = h("p", { role: "status", class: "muted", text: "Loading projects…" });
  var dialog = h("dialog", { class: "library-new", "aria-labelledby": "new-heading" },
    h("h2", { id: "new-heading", text: "Add to your library" }), note, actions,
    h("div", { class: "row" }, h("a", { href: "#/projects/new" }, icon("folder"), "New project"),
      h("span", { class: "spacer" }), h("button", { type: "button", class: "secondary", onclick: function () { dialog.close(); } }, "Cancel")));
  function choose(action) {
    location.hash = "#/p/" + enc(project.value) + "/" + action;
  }
  actions.append(h("label", { htmlFor: "destination", text: "Save in project" }), project,
    h("button", { type: "button", onclick: function () { choose("new"); } }, icon("doc"), "New document"),
    h("button", { type: "button", class: "secondary", onclick: function () { choose("upload"); } }, icon("upload"), "Upload file"));
  app.append(dialog);
  dialog.addEventListener("close", function () { dialog.remove(); });
  dialog.showModal();
  api("GET", "/api/projects").then(function (r) {
    if (!dialog.open || !dialog.isConnected) return;
    if (!r.projects.length) { note.textContent = "Create a project first. Each project keeps its files and agent access together."; return; }
    r.projects.forEach(function (p) { project.append(h("option", { value: p.id, text: p.title })); });
    note.hidden = true; actions.hidden = false; project.focus();
  }).catch(function () { note.textContent = "Projects couldn't load. Close this window and try again."; });
}
