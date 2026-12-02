// Loads the built bundle (dist/main.js) the way Obsidian does (CommonJS, `require("obsidian")`) with a stand-in
// obsidian module backed by a real directory and real HTTP. Checks the glue in main.ts: settings load, secret
// lookup, commands, a sync into the vault folder and a push writing link fields back.
// Needs a running library: AL_SMOKE_BASE (MCP host URL) and AL_SMOKE_KEY_FILE (file holding an API key that can
// read/write AL_SMOKE_INBOX and AL_SMOKE_PUSH). Skipped when they're unset.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Module } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const ready = env.AL_SMOKE_BASE && env.AL_SMOKE_KEY_FILE && existsSync(join(here, "../dist/main.js"));

test("built plugin: loads, syncs the inbox and pushes a note", { skip: !ready && "set AL_SMOKE_BASE/AL_SMOKE_KEY_FILE and run npm run build" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "al-obsidian-smoke-"));
  try {
    const notices: string[] = [];
    const secrets = new Map([["agent-library-api-key", readFileSync(env.AL_SMOKE_KEY_FILE!, "utf8").trim()]]);
    let data: any = { baseUrl: env.AL_SMOKE_BASE, inboxProjects: [env.AL_SMOKE_INBOX ?? "launch"], pollMinutes: 0, pushProject: env.AL_SMOKE_PUSH ?? "notes" };
    const fake = makeObsidian(dir, notices);
    const app = fake.app(secrets);
    const req = createRequire(import.meta.url);
    const orig = (Module as any)._load;
    (Module as any)._load = function (name: string, ...rest: unknown[]) { return name === "obsidian" ? fake.module : orig.call(this, name, ...rest); };
    let Plugin: any;
    try { Plugin = req(join(here, "../dist/main.js")).default; } finally { (Module as any)._load = orig; }

    const plugin = new Plugin(app, { id: "agent-library" });
    plugin.loadData = async () => data;
    plugin.saveData = async (d: unknown) => { data = JSON.parse(JSON.stringify(d)); };
    await plugin.onload();
    assert.deepEqual(Object.keys(fake.commands).sort(), ["copy-link", "send-note", "sync-inbox"]);
    assert.equal(fake.settingTabs.length, 1);
    fake.settingTabs[0].display(); // renders without throwing

    await plugin.syncNow(true);
    const files = walk(dir);
    assert.ok(files.some((f) => f.startsWith("Agent Library/") && f.endsWith(".md")), `inbox files: ${files.join(", ")}`);
    assert.ok(data.mirrors[data.inboxProjects[0]].cursor, "cursor persisted through saveData");
    assert.ok(!JSON.stringify(data).includes(secrets.get("agent-library-api-key")!), "the key never lands in data.json");

    mkdirSync(join(dir, "Notes"), { recursive: true });
    writeFileSync(join(dir, "Notes/Smoke note.md"), "# Smoke\n\nsent by the smoke test\n");
    fake.active = fake.file("Notes/Smoke note.md");
    assert.equal(fake.commands["send-note"].checkCallback(true), true);
    await plugin.sendFiles([fake.active], "Notes");
    const sent = readFileSync(join(dir, "Notes/Smoke note.md"), "utf8");
    assert.ok(!notices.some((n) => /couldn't send/.test(n)), notices.join(" | "));
    assert.match(sent, /^---\nagent-library-project: "[^"]+"\nagent-library-id: "art_[^"]+"\nagent-library-revision: 1\nagent-library-url: "http/);
    assert.ok(sent.endsWith("# Smoke\n\nsent by the smoke test\n"));
    assert.ok(notices.some((n) => /1 created/.test(n)), notices.join(" | "));
    plugin.onunload();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function walk(root: string, rel = ""): string[] {
  return readdirSync(join(root, rel)).flatMap((n) => {
    const p = rel ? `${rel}/${n}` : n;
    return statSync(join(root, p)).isDirectory() ? walk(root, p) : [p];
  });
}

/** Just enough of the obsidian API for main.ts, backed by a real directory. */
function makeObsidian(root: string, notices: string[]) {
  class TAbstractFile { path = ""; name = ""; parent: any = null; }
  class TFile extends TAbstractFile { basename = ""; extension = ""; stat = { ctime: 0, mtime: 0, size: 0 }; }
  class TFolder extends TAbstractFile { children: any[] = []; }
  const file = (p: string) => {
    if (!existsSync(join(root, p)) || statSync(join(root, p)).isDirectory()) return null;
    const f = new TFile(); f.path = p; f.name = p.split("/").pop()!;
    f.extension = f.name.includes(".") ? f.name.split(".").pop()! : ""; f.basename = f.name.replace(/\.[^.]+$/, "");
    const d = p.split("/").slice(0, -1).join("/"); const parent = new TFolder(); parent.path = d; f.parent = parent;
    const st = statSync(join(root, p)); f.stat = { ctime: st.birthtimeMs, mtime: st.mtimeMs, size: st.size };
    return f;
  };
  const folder = (p: string) => (existsSync(join(root, p)) && statSync(join(root, p)).isDirectory() ? Object.assign(new TFolder(), { path: p }) : null);
  const write = (p: string, d: string | ArrayBuffer) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), typeof d === "string" ? d : Buffer.from(d)); };
  const readBin = (p: string) => { const b = readFileSync(join(root, p)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
  const commands: Record<string, any> = {};
  const settingTabs: any[] = [];
  const chain: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : () => chain), apply: () => chain });
  const el: any = new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : () => el) });
  const out: any = {
    commands, settingTabs, active: null as any, file,
    app: (secrets: Map<string, string>) => ({
      secretStorage: { getSecret: (id: string) => secrets.get(id) ?? null, setSecret: (id: string, v: string) => secrets.set(id, v), listSecrets: () => [...secrets.keys()] },
      workspace: { getActiveFile: () => out.active, on: () => ({}), onLayoutReady: (cb: () => void) => cb() },
      metadataCache: { getFileCache: () => null },
      vault: {
        getFileByPath: file, getFolderByPath: folder,
        read: async (f: any) => readFileSync(join(root, f.path), "utf8"), readBinary: async (f: any) => readBin(f.path),
        create: async (p: string, t: string) => { write(p, t); return file(p); }, createBinary: async (p: string, d: ArrayBuffer) => { write(p, d); return file(p); },
        modify: async (f: any, t: string) => write(f.path, t), modifyBinary: async (f: any, d: ArrayBuffer) => write(f.path, d),
        process: async (f: any, fn: (s: string) => string) => { const t = fn(readFileSync(join(root, f.path), "utf8")); write(f.path, t); return t; },
        createFolder: async (p: string) => { mkdirSync(join(root, p), { recursive: true }); return folder(p); },
      },
      fileManager: {
        renameFile: async (f: any, to: string) => { const d = readBin(f.path); write(to, d); rmSync(join(root, f.path)); },
        trashFile: async (f: any) => rmSync(join(root, f.path)),
      },
    }),
    module: {
      TFile, TFolder, TAbstractFile,
      Plugin: class {
        app: any; manifest: any;
        constructor(app: any, manifest: any) { this.app = app; this.manifest = manifest; }
        addStatusBarItem() { return { setText: () => {} }; }
        addSettingTab(t: any) { settingTabs.push(t); }
        addRibbonIcon() {} registerEvent() {}
        addCommand(c: any) { commands[c.id] = c; }
        registerInterval(id: number) { return id; }
      },
      PluginSettingTab: class { app: any; containerEl = el; constructor(app: any) { this.app = app; } },
      Setting: class { constructor() { return chain; } },
      SecretComponent: class { constructor() { return chain; } },
      Modal: class { contentEl = el; constructor() {} setTitle() {} open() {} close() {} },
      SuggestModal: class { constructor() {} setPlaceholder() {} open() {} },
      Notice: class { constructor(m: string) { notices.push(m); } },
      normalizePath: (p: string) => p.replace(/\/+/g, "/").replace(/^\/|\/$/g, ""),
      requestUrl: async (r: any) => {
        const res = await fetch(r.url, { method: r.method, headers: r.headers, body: r.body });
        const buf = await res.arrayBuffer();
        return { status: res.status, headers: Object.fromEntries(res.headers), arrayBuffer: buf, text: new TextDecoder().decode(buf) };
      },
    },
  };
  return out;
}
