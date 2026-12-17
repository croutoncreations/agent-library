// ---------- Markdown flavor per project (docs/obsidian-markup.md) ----------
// A toggle among the project's actions: "Obsidian syntax" on/off. Owner only; the server checks too.
function mfToggle(pid, msg) {
  var box = h("input", { type: "checkbox", "aria-describedby": "mf-help-" + pid });
  var label = h("label", { class: "ghost md-flavor", title: "Show [[wikilinks]], ![[embeds]], callouts, ==highlights== and %%comments%% the way Obsidian does, and hide frontmatter. Only the preview changes; the text stays as written." },
    box, h("span", { id: "mf-help-" + pid, text: "Obsidian syntax" }));
  label.hidden = true;
  api("GET", "/api/projects/" + enc(pid) + "/markdown-settings", undefined, { noAuthRedirect: true })
    .then(function (s) { box.checked = s.flavor === "obsidian"; label.hidden = false; })
    .catch(function () {}); // older server, or offline: no toggle
  box.addEventListener("change", async function () {
    var want = box.checked ? "obsidian" : "standard";
    box.disabled = true;
    try {
      var s = await api("PUT", "/api/projects/" + enc(pid) + "/markdown-settings", { flavor: want });
      box.checked = s.flavor === "obsidian";
      showMsg(msg, box.checked ? "Documents in this project now show Obsidian syntax." : "Documents in this project now show standard Markdown.", true);
    } catch (e) { box.checked = !box.checked; showErr(msg, e); }
    box.disabled = false;
  });
  return label;
}
