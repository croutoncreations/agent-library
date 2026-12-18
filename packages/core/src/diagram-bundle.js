// Diagram renderer (docs/diagrams.md): the pinned Mermaid browser bundle followed by web/diagram-worker.js.txt, served
// same-origin at /diagram.<sha16>.js and run only as a Web Worker in the reader's browser (never on the server).
// Mermaid is pinned by version and SHA-256; scripts/check-diagram.mjs (CI) verifies both pins and DIAGRAM_JS_SHA256.
// "@agent-library/mermaid.txt" is node_modules/mermaid/dist/mermaid.min.js, loaded as text (scripts/build.mjs, test/load-worker.mjs).
import MERMAID_JS from "@agent-library/mermaid.txt";
import WORKER_GLUE from "./web/diagram-worker.js.txt";

export const MERMAID_VERSION = "13.0.0";
export const MERMAID_SHA256 = "bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5";
export const DIAGRAM_JS = MERMAID_JS.replace(/\n*$/, "\n") + WORKER_GLUE;
export const DIAGRAM_JS_SHA256 = "871189d07890a31022907445153913606f78ed4aabb1600c3744cd316b41c721";
