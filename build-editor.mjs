// Final step. Verify both the historical editor and the new source build before replacing the module.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { compileEditor } from "./editor/compile.mjs";
const read = (f) => readFileSync(f, "utf8"),
  sha = (s) => createHash("sha256").update(s).digest("hex");
const input = read("src/index.js"),
  base = JSON.parse(read("html-page-fixes-preservation.json")).integrated_sha256;
if (sha(input) !== base) throw Error("Run build-html-page-fixes.mjs first");
function once(s) {
  const i = input.indexOf(s);
  if (i < 0 || input.lastIndexOf(s) !== i) throw Error("Expected one " + s);
  return i;
}
const start = once("// src/editor-bundle.ts\n"),
  end = once("\n// src/ui.ts\n"),
  cssAt = once("var APP_CSS = `") + "var APP_CSS = `".length;
const old = input.slice(start, end);
const pin = JSON.parse(read("editor/provenance.json"));
const prior = runInNewContext(old + "\n({text:EDITOR_JS,hash:EDITOR_JS_SHA256})", {}, { timeout: 1000 });
if (
  prior.hash !== pin.embeddedUnmodifiedSha256 ||
  sha(prior.text) !== prior.hash ||
  sha(old) !== pin.baselineModuleSha256
)
  throw Error("Unexpected historical editor module " + sha(old));
const editor = await compileEditor(),
  hash = sha(editor);
if (hash !== pin.librarySha256) throw Error("Review the editor source and update librarySha256: " + hash);
const module =
  '// src/editor-bundle.ts\nvar EDITOR_JS_SHA256 = "' +
  hash +
  '";\nvar EDITOR_JS = ' +
  JSON.stringify(editor) +
  ";\n";
const css = read("editor/library.css");
if (css.includes("`") || css.includes("${") || css.includes("\\") || !(start < end && end < cssAt))
  throw Error("Invalid editor CSS or module order");
const result = input.slice(0, start) + module + input.slice(end, cssAt) + css + input.slice(cssAt);
const pos = cssAt + module.length - old.length;
if (
  result.slice(0, start) + old + result.slice(start + module.length, pos) + result.slice(pos + css.length) !==
  input
)
  throw Error("Bytes outside editor changed");
writeFileSync("src/index.js", result);
writeFileSync(
  "editor-preservation.json",
  JSON.stringify(
    {
      base_html_page_sha256: base,
      integrated_sha256: sha(result),
      original_module_sha256: sha(old),
      editor_sha256: hash,
      css_sha256: sha(css),
    },
    null,
    2,
  ) + "\n",
);
