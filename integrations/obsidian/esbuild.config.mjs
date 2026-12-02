// Bundles src/main.ts into main.js (CommonJS, as Obsidian loads plugins). `--check` builds in memory only.
import { build } from "esbuild";
import { writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const check = process.argv.includes("--check");
const out = await build({
  entryPoints: [join(here, "src/main.ts")],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2022",
  // Provided by Obsidian at runtime.
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
  write: false,
  logLevel: "warning",
  legalComments: "inline",
  banner: { js: "/* Agent Library for Obsidian. MIT licensed. Source: https://github.com/croutoncreations/agent-library/tree/main/integrations/obsidian */" },
});
const js = out.outputFiles[0].text;
if (/require\("(?!obsidian")[^"]+"\)/.test(js)) throw new Error("bundle requires a module Obsidian doesn't provide");
if (check) { console.log(`ok: main.js would be ${js.length} bytes`); process.exit(0); }
const dist = join(here, "dist");
mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, "main.js"), js);
// Obsidian loads main.js as CommonJS; say so for Node too (tests require() the built file).
writeFileSync(join(dist, "package.json"), '{ "type": "commonjs" }\n');
copyFileSync(join(here, "manifest.json"), join(dist, "manifest.json"));
console.log(`built ${join(dist, "main.js")} (${js.length} bytes)`);
