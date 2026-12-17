// Project search announces its result count: the list changes silently otherwise, so a screen-reader user
// who types in the search box gets no feedback. Checks the shipped bundle's project view (no browser needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const bundle = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const view = bundle.slice(bundle.indexOf("async function viewList("));

test("project view has a polite, visually hidden status region for search results", () => {
  assert.match(view, /var found = h\("p", \{ class: "sr-only", role: "status", "aria-live": "polite" \}\)/);
  assert.match(view, /msg, found, list, empty, more\)/);
  assert.match(bundle, /\.sr-only\{position:absolute;width:1px;height:1px;/);
});

test("the count is written after each search load, and cleared without a term", () => {
  assert.match(view, /found\.textContent = term \? \(r\.artifacts\.length \? r\.artifacts\.length \+ \(cursor \? "\+ results"/);
  assert.match(view, /"No results"\) : ""/);
});
