// All modes share the same adapter. View changes never serialize the preview back into the document.
import { mountEditor as mountSource } from "./editor.js";
import { EditorView } from "@codemirror/view";
import { StateEffect } from "@codemirror/state";
import { renderMarkdown } from "library-markdown";
import { richMode, styleText } from "./inline.js";
import { cleanDraft, maxDraft } from "./draft.js";

function element(tag, cls, text) {
  const node = document.createElement(tag);
  node.className = cls;
  if (text) node.textContent = text;
  return node;
}
function group(label, cls) {
  const node = element("div", cls);
  node.setAttribute("role", "group");
  node.setAttribute("aria-label", label);
  return node;
}
function button(text) {
  const node = element("button", "secondary", text);
  node.type = "button";
  return node;
}
function format(view, mark, prefix) {
  if (view.state.readOnly) return;
  const { from, to } = view.state.selection.main,
    doc = view.state.doc;
  if (mark) {
    const body = doc.sliceString(from, to) || "text";
    const undo =
      from !== to &&
      from >= mark.length &&
      doc.sliceString(from - mark.length, from) === mark &&
      doc.sliceString(to, to + mark.length) === mark;
    const start = from + (undo ? -mark.length : mark.length);
    view.dispatch({
      changes: undo
        ? { from: from - mark.length, to: to + mark.length, insert: body }
        : { from, to, insert: mark + body + mark },
      selection: { anchor: start, head: start + body.length },
      scrollIntoView: true,
      userEvent: "input.format",
    });
  } else {
    const line = doc.lineAt(from),
      last = doc.lineAt(Math.max(from, to - 1)),
      changes = [];
    for (let n = line.number; n <= last.number; n++) {
      const l = doc.line(n);
      changes.push(
        l.text.startsWith(prefix)
          ? { from: l.from, to: l.from + prefix.length, insert: "" }
          : { from: l.from, insert: prefix },
      );
    }
    view.dispatch({ changes, scrollIntoView: true, userEvent: "input.format" });
  }
  view.focus();
}
export function mountEditor(parent, opts) {
  const editor = mountSource(parent, opts);
  if (opts.lang !== "markdown") return editor;
  const view = editor.view,
    scroll = view.scrollDOM;
  const bar = element("div", "md-bar"),
    modes = group("Editing layout", "tabs md-modes"),
    tools = group("Markdown formatting", "md-tools");
  const hint = element("p", "muted small md-hint"),
    preview = element("section", "md-preview"),
    out = element("div", "preview");
  preview.setAttribute("aria-label", "Live draft preview");
  out.tabIndex = 0;
  preview.append(element("div", "eyebrow", "Live draft preview"), out);
  bar.append(modes, tools);
  parent.classList.add("md-editor");
  parent.insertBefore(bar, editor.dom);
  parent.insertBefore(hint, editor.dom);
  parent.append(preview);
  let mode = "source",
    timer;
  function paint() {
    clearTimeout(timer);
    if (mode !== "split") return;
    if (view.state.doc.length > maxDraft) {
      out.textContent = "Live preview paused for drafts over 50,000 characters.";
      return;
    }
    const top = out.scrollTop;
    out.replaceChildren(cleanDraft(renderMarkdown(editor.value, () => null)));
    out.scrollTop = top;
  }
  function updateHint() {
    hint.hidden = mode === "source";
    hint.textContent =
      mode === "inline"
        ? view.state.doc.length > maxDraft
          ? "Inline formatting paused for drafts over 50,000 characters."
          : "Select a line or table cell to edit its Markdown."
        : "Links and media are available in the saved Preview.";
  }
  for (const [name, mark, prefix] of [
    ["Bold", "**"],
    ["Italic", "*"],
    ["Code", "`"],
    ["Heading", null, "## "],
    ["List", null, "- "],
    ["Quote", null, "> "],
  ]) {
    const b = button(name);
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = () => format(view, mark, prefix);
    tools.append(b);
  }
  // Listen to document changes, including silent draft recovery and remote updates.
  view.dispatch({
    effects: StateEffect.appendConfig.of([
      richMode.of([]),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          if (u.startState.doc.length > maxDraft !== u.state.doc.length > maxDraft) updateHint();
          if (mode === "split") {
            clearTimeout(timer);
            timer = setTimeout(paint, 150);
          }
        }
        if (u.startState.readOnly !== u.state.readOnly)
          for (const b of tools.children) b.disabled = u.state.readOnly;
      }),
    ]),
  });
  function choose(next) {
    mode = next;
    for (const b of modes.children) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
    preview.hidden = mode !== "split";
    parent.classList.toggle("md-split", !preview.hidden);
    parent.classList.toggle("md-inline", mode === "inline");
    styleText(view, mode === "inline");
    updateHint();
    paint();
  }
  for (const [value, name] of [
    ["source", "Markdown"],
    ["split", "Split"],
    ["inline", "Inline"],
  ]) {
    const b = button(name);
    b.dataset.mode = value;
    b.onclick = () => choose(value);
    modes.append(b);
  }
  choose("source");
  editor.addEventListener("scroll", () => {
    const range = scroll.scrollHeight - scroll.clientHeight;
    if (range > 0 && mode === "split")
      out.scrollTop = (scroll.scrollTop / range) * (out.scrollHeight - out.clientHeight);
  });
  const destroy = editor.destroy;
  editor.destroy = () => {
    clearTimeout(timer);
    destroy();
    bar.remove();
    hint.remove();
    preview.remove();
    parent.classList.remove("md-editor", "md-split", "md-inline");
  };
  return editor;
}
