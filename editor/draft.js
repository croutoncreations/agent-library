// Draft previews are local. Keep links inert and leave attachment resolution to the authorized saved preview.
const tags = new Set(
  "H1 H2 H3 H4 H5 H6 P UL OL LI PRE CODE EM STRONG BLOCKQUOTE A TABLE THEAD TBODY TR TH TD BR".split(" "),
);
export const maxDraft = 50000;
export function cleanDraft(html) {
  const temp = document.createElement("template");
  temp.innerHTML = html;
  for (const el of temp.content.querySelectorAll("*")) {
    if (!tags.has(el.tagName) || el.namespaceURI !== "http://www.w3.org/1999/xhtml") {
      el.replaceWith(el.textContent);
      continue;
    }
    for (const attr of [...el.attributes])
      if (attr.name !== "class" && attr.name !== "scope") el.removeAttribute(attr.name);
  }
  return temp.content;
}
