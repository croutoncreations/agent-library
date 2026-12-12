// Bundle the production adapter with the Worker's exact table and Markdown renderer.
import { build, version } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
export async function compileEditor() {
  if (version !== "0.28.2") throw Error("Expected esbuild 0.28.2");
  const result = await build({
    entryPoints: [fileURLToPath(new URL("./library.js", import.meta.url))],
    bundle: true,
    minify: true,
    format: "iife",
    globalName: "AL_EDITOR",
    target: ["es2020"],
    legalComments: "none",
    write: false,
    platform: "browser",
    charset: "utf8",
    plugins: [
      {
        name: "library-markdown",
        setup(b) {
          b.onResolve({ filter: /^library-markdown$/ }, () => ({ path: "markdown", namespace: "library" }));
          b.onLoad({ filter: /.*/, namespace: "library" }, () => ({
            contents:
              "const __name = fn => fn;\n" +
              readFileSync(new URL("../src/render/markdown.module.js", import.meta.url), "utf8") +
              "\nexport {renderMarkdown,inline,renderTable,isTableStart,TABLE_MAX_CELLS};",
          }));
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}
