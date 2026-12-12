import { Compartment, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { inline, renderTable, isTableStart, TABLE_MAX_CELLS } from "library-markdown";
import { cleanDraft, maxDraft } from "./draft.js";
import { WidgetType } from "@codemirror/view";
import { StateField, StateEffect } from "@codemirror/state";

// Keep a table-only document unchanged when there is no adjacent line to move to.
const collapse = StateEffect.define();
const collapsed = StateField.define({
  create: () => false,
  update: (value, tr) => tr.effects.some((e) => e.is(collapse)) || (!tr.docChanged && !tr.selection && value),
});
// Ask the same Markdown renderer as Split which rows belong to each table.
const tableRanges = StateField.define({
  create: (state) => tablesIn(state.doc),
  update: (old, tr) => (tr.docChanged ? tablesIn(tr.newDoc) : old),
});
function tablesIn(doc) {
  const ranges = [];
  if (doc.length > maxDraft) return ranges;
  const lines = doc.toString().split("\n"),
    budget = { cells: TABLE_MAX_CELLS };
  for (let i = 0; i < lines.length; i++) {
    if (/^\x60{3}/.test(lines[i])) {
      while (++i < lines.length && !/^\x60{3}/.test(lines[i])) {}
      continue;
    }
    if (!isTableStart(lines, i, budget)) continue;
    const table = renderTable(lines, i, (s) => inline(s, null), budget);
    ranges.push({
      start: i + 1,
      end: table.next,
      from: doc.line(i + 1).from,
      to: doc.line(table.next).to,
      html: table.html,
    });
    i = table.next - 1;
  }
  return ranges;
}
function cellEdit(line, index) {
  const text = line.text;
  let i = text.match(/^\s*\|/)?.[0].length || 0,
    ticks = 0;
  let start = i;
  for (; i < text.length; i++) {
    if (text[i] === "\\" && text[i + 1] === "|") {
      i++;
      continue;
    }
    if (text[i] === "`") {
      let n = 1;
      while (text[i + n] === "`") n++;
      ticks = ticks === 0 ? n : ticks === n ? 0 : ticks;
      i += n - 1;
    } else if (text[i] === "|" && !ticks) {
      if (index === 0) break;
      index--;
      start = i + 1;
    }
  }
  // The renderer pads short rows with empty cells. Never select the last
  // existing value when the requested column has no source yet.
  if (index > 0) {
    // An unmatched code span would swallow new pipes. Reveal the source only.
    const insert = ticks ? "" : " | ".repeat(index);
    return { changes: { from: line.to, insert }, selection: { anchor: line.to + insert.length } };
  }
  while (start < i && /\s/.test(text[start])) start++;
  while (i > start && /\s/.test(text[i - 1])) i--;
  return { selection: { anchor: line.from + start, head: line.from + i } };
}
class TablePreview extends WidgetType {
  constructor(range, active) {
    super();
    this.range = range;
    this.active = active;
  }
  eq(other) {
    return (
      this.range.start === other.range.start &&
      this.range.end === other.range.end &&
      this.range.html === other.range.html &&
      this.active === other.active
    );
  }
  toDOM(view) {
    const wrap = document.createElement("div");
    wrap.className = "inline-table";
    const action = document.createElement("button");
    action.type = "button";
    action.className = "ghost";
    action.textContent = this.active ? "Done editing" : "Edit Markdown";
    const scroll = document.createElement("div");
    scroll.className = "preview table-scroll";
    if (this.active) scroll.setAttribute("aria-hidden", "true");
    scroll.append(cleanDraft(this.range.html));
    // Keep the browser from moving the contenteditable caret to the edge of
    // the widget before click resolves the selected cell.
    wrap.onmousedown = (event) => {
      if (event.target.closest("td,th,button")) event.preventDefault();
    };
    wrap.append(action, scroll);
    const edit = (row, col) => {
      if (view.state.readOnly) return;
      const line = view.state.doc.line(this.range.start + (row ? row + 1 : 0));
      view.focus();
      view.dispatch({ ...cellEdit(line, col), scrollIntoView: true });
    };
    action.onclick = () => (this.active ? finishTable(view, this.range) : edit(0, 0));
    scroll.onclick = (e) => {
      const cell = e.target.closest("th,td");
      if (cell) edit(cell.parentElement.rowIndex, cell.cellIndex);
    };
    return wrap;
  }
}
function finishTable(view, range) {
  const doc = view.state.doc;
  const anchor =
    range.end < doc.lines
      ? doc.line(range.end + 1).from
      : range.start > 1
        ? doc.line(range.start - 1).to
        : doc.length;
  if (range.start === 1 && range.end === doc.lines) {
    view.dispatch({ effects: collapse.of(true), selection: { anchor }, scrollIntoView: true });
  } else view.dispatch({ selection: { anchor }, scrollIntoView: true });
  view.focus();
}
import { Decoration } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
export const richMode = new Compartment();
function decorations(state) {
  const doc = state.doc,
    selected = state.selection.main;
  const from = doc.lineAt(selected.from).from,
    to = doc.lineAt(selected.to).to;
  if (doc.length > maxDraft) return Decoration.none;
  const marks = [],
    tables = state.field(tableRanges);
  for (const table of tables) {
    const active = !state.field(collapsed) && from <= table.to && to >= table.from;
    const widget = new TablePreview(table, active);
    if (active) {
      for (let row = table.start; row <= table.end; row++)
        marks.push(Decoration.line({ class: "rich-source-row" }).range(doc.line(row).from));
      marks.push(Decoration.widget({ widget, block: true, side: 1 }).range(table.to));
    } else marks.push(Decoration.replace({ widget, block: true }).range(table.from, table.to));
  }
  let current = 0;
  const decorate = (at, cls) => marks.push(Decoration.line({ class: cls }).range(at));
  syntaxTree(state).iterate({
    enter(node) {
      while (tables[current] && tables[current].to < node.from) current++;
      if (tables[current] && node.from >= tables[current].from && node.to <= tables[current].to) return false;
      const line = doc.lineAt(node.from),
        active = line.from <= to && line.to >= from;
      if (/^ATXHeading/.test(node.name)) decorate(line.from, "rich-heading rich-" + node.name.slice(-1));
      if (node.name === "QuoteMark") decorate(line.from, "rich-quote");
      if (node.name === "ListMark") decorate(line.from, "rich-item");
      if (node.name === "InlineCode")
        marks.push(Decoration.mark({ class: "rich-code" }).range(node.from, node.to));
      if (active) return;
      if ((node.name === "Image" || node.name === "Link") && node.to <= line.to) {
        const label = node.node.getChildren("LinkMark");
        if (label.length >= 2 && label[0].to < label[1].from) {
          marks.push(Decoration.replace({}).range(node.from, label[0].to));
          marks.push(
            Decoration.mark({ class: node.name === "Image" ? "rich-image" : "rich-link" }).range(
              label[0].to,
              label[1].from,
            ),
          );
          marks.push(Decoration.replace({}).range(label[1].from, node.to));
          return false;
        }
      }
      if (["HeaderMark", "EmphasisMark", "QuoteMark", "CodeMark"].includes(node.name)) {
        let end = node.to;
        if (
          (node.name === "HeaderMark" || node.name === "QuoteMark") &&
          doc.sliceString(end, end + 1) === " "
        )
          end++;
        if (node.name !== "CodeMark" || node.node.parent?.name === "InlineCode")
          marks.push(Decoration.replace({}).range(node.from, end));
      }
    },
  });
  return Decoration.set(marks, true);
}
const stylings = StateField.define({
  create: decorations,
  update(value, tr) {
    return tr.docChanged ||
      tr.selection ||
      tr.effects.some((e) => e.is(collapse)) ||
      syntaxTree(tr.state) !== syntaxTree(tr.startState)
      ? decorations(tr.state)
      : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
const finishKey = Prec.high(
  keymap.of([
    {
      key: "Mod-Enter",
      run(view) {
        const pos = view.state.selection.main.head;
        const range = view.state.field(tableRanges).find((t) => t.from <= pos && t.to >= pos);
        if (!range || view.state.field(collapsed)) return false;
        finishTable(view, range);
        return true;
      },
    },
  ]),
);
export function styleText(view, on) {
  view.dispatch({ effects: richMode.reconfigure(on ? [tableRanges, collapsed, stylings, finishKey] : []) });
  view.requestMeasure();
}
