// A saved (offline) image preview is a focus stop, so it must open the full-size view from the
// keyboard like the online preview does, and offer the same named "View full size" button.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const file of ["src/web/app.js", "src/index.js"]) {
  test(`${file}: offline saved image opens full size with Enter/Space and a button`, () => {
    const src = readFileSync(file, "utf8");
    const line = src.split("\n").find((l) => l.includes("openLightbox(u, it.title)") && l.includes('class: "media"'));
    assert.ok(line, "saved-copy image branch present");
    assert.match(line, /onkeydown: function \(e\) \{ if \(e\.key === "Enter" \|\| e\.key === " "\)/);
    assert.match(line, /icon\("expand"\), "View full size"/);
  });
}
