import {
  App, Modal, Notice, Plugin, PluginSettingTab, SecretComponent, Setting, SuggestModal, TFile, TFolder,
  normalizePath, requestUrl, type TAbstractFile,
} from "obsidian";
import { ApiError, LibraryClient, normalizeBase, sha256Hex, type HttpRequest, type HttpResponse, type Project } from "./api.ts";
import { readLinkFields, stripLinkFields } from "./frontmatter.ts";
import { InboxMirror, projectRoot, type MirrorState, type SyncReport } from "./inbox.ts";
import { safeFolderPath } from "./paths.ts";
import { applyLink, libraryFolder, linkUpdate, pushNote, targetProjectFor, type PushOutcome } from "./push.ts";
import type { VaultLike } from "./vault.ts";

interface Settings {
  baseUrl: string;
  /** Name of the SecretStorage entry holding the API key (never the key itself). */
  apiKeySecret: string;
  inboxRoot: string;
  inboxProjects: string[];
  pollMinutes: number;
  pushProject: string;
  pushFolder: string;
  mirrors: Record<string, MirrorState & { root: string }>;
  projectTitles: Record<string, string>;
}

const DEFAULTS: Settings = {
  baseUrl: "", apiKeySecret: "agent-library-api-key", inboxRoot: "Agent Library", inboxProjects: [], pollMinutes: 5,
  pushProject: "", pushFolder: "From Obsidian", mirrors: {}, projectTitles: {},
};
const POLL_CHOICES = [0, 1, 5, 15, 60];

export default class AgentLibraryPlugin extends Plugin {
  settings: Settings = structuredClone(DEFAULTS);
  private status!: HTMLElement;
  private running: Promise<void> | null = null;
  private timer: number | null = null;

  async onload() {
    this.settings = Object.assign(structuredClone(DEFAULTS), await this.loadData());
    this.status = this.addStatusBarItem();
    this.addSettingTab(new AgentLibrarySettingTab(this.app, this));

    this.addRibbonIcon("inbox", "Agent Library: sync inbox", () => void this.syncNow(true));
    this.addCommand({ id: "sync-inbox", name: "Sync agent inbox now", callback: () => void this.syncNow(true) });
    this.addCommand({
      id: "send-note", name: "Send current note to Agent Library",
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || f.extension !== "md") return false;
        if (!checking) void this.sendFiles([f], f.parent?.path ?? "");
        return true;
      },
    });
    this.addCommand({
      id: "copy-link", name: "Copy Agent Library link for current note",
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        const url = f && this.app.metadataCache.getFileCache(f)?.frontmatter?.["agent-library-url"];
        if (typeof url !== "string") return false;
        if (!checking) void copyText(url).then((ok) => new Notice(ok ? "Agent Library link copied" : url));
        return true;
      },
    });
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (file instanceof TFile && file.extension === "md")
        menu.addItem((i) => i.setTitle("Send to Agent Library").setIcon("upload").onClick(() => void this.sendFiles([file], file.parent?.path ?? "")));
      else if (file instanceof TFolder)
        menu.addItem((i) => i.setTitle("Send folder to Agent Library").setIcon("upload").onClick(() => void this.sendFolder(file)));
    }));

    this.app.workspace.onLayoutReady(() => { this.schedule(); if (this.settings.pollMinutes > 0) void this.syncNow(false); });
    this.setStatus("");
  }

  onunload() { if (this.timer !== null) window.clearInterval(this.timer); }

  async saveSettings() { await this.saveData(this.settings); }

  /** Settings changed by another device through vault sync: never overwrite them with stale state. */
  async onExternalSettingsChange() { this.settings = Object.assign(structuredClone(DEFAULTS), await this.loadData()); this.schedule(); }

  schedule() {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    if (this.settings.pollMinutes > 0) this.timer = this.registerInterval(window.setInterval(() => void this.syncNow(false), this.settings.pollMinutes * 60_000));
  }

  apiKey(): string | null { return this.settings.apiKeySecret ? this.app.secretStorage.getSecret(this.settings.apiKeySecret) : null; }

  client(): LibraryClient {
    if (!this.settings.baseUrl) throw new ApiError(0, "no_url", "Set the Agent Library URL in the plugin settings");
    return new LibraryClient(this.settings.baseUrl, () => this.apiKey(), obsidianTransport);
  }

  // ---------- inbox ----------

  syncNow(manual: boolean): Promise<void> {
    if (this.running) { if (manual) new Notice("Agent Library: a sync is already running"); return this.running; }
    this.running = this.runSync(manual).finally(() => { this.running = null; });
    return this.running;
  }

  private async runSync(manual: boolean) {
    const ids = this.settings.inboxProjects;
    if (!ids.length) { if (manual) new Notice("Agent Library: choose inbox projects in the plugin settings"); return; }
    let api: LibraryClient;
    try { api = this.client(); } catch (e) { this.fail(e, manual); return; }
    this.setStatus("syncing…");
    const total: SyncReport = { written: 0, moved: 0, removed: 0, keptLocal: [], skipped: 0, resynced: false };
    const errors: string[] = [];
    try {
      const projects = await api.projects();
      for (const p of projects) this.settings.projectTitles[p.id] = p.title;
      for (const id of ids) {
        const p = projects.find((x) => x.id === id);
        if (!p) { errors.push(`${this.settings.projectTitles[id] ?? id}: this API key can't read it`); continue; }
        try {
          const r = await this.mirrorFor(api, p).sync();
          total.written += r.written; total.moved += r.moved; total.removed += r.removed; total.skipped += r.skipped;
          total.keptLocal.push(...r.keptLocal);
        } catch (e) { errors.push(`${p.title}: ${msg(e)}`); }
      }
    } catch (e) { errors.push(msg(e)); }
    await this.saveSettings();
    const changed = total.written + total.moved + total.removed;
    this.setStatus(errors.length ? "sync failed" : `synced ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
    if (errors.length) new Notice(`Agent Library sync: ${errors.join("; ")}`, 10_000);
    else if (manual || changed) new Notice(`Agent Library: ${changed ? `${total.written} updated, ${total.moved} moved, ${total.removed} removed` : "inbox is up to date"}`);
    if (total.keptLocal.length) new Notice(`Agent Library: your edits to inbox files were kept as ${total.keptLocal.map((p) => `"${p}"`).join(", ")}. Use "Send to Agent Library" to send changes back.`, 15_000);
  }

  private mirrorFor(api: LibraryClient, p: Project): InboxMirror {
    const root = normalizePath(projectRoot(safeFolderPath(this.settings.inboxRoot) || "Agent Library", p.title));
    let st = this.settings.mirrors[p.id];
    // The vault folder for this project changed (renamed project, new inbox root): start a fresh mirror.
    // Files under the old folder are left where they are.
    if (!st || st.root !== root) st = this.settings.mirrors[p.id] = { root, cursor: null, items: {} };
    return new InboxMirror(api, new ObsidianVault(this.app), p.id, root, st, () => this.saveSettings());
  }

  // ---------- push ----------

  private async sendFolder(folder: TFolder) {
    const files: TFile[] = [];
    const walk = (f: TAbstractFile) => { if (f instanceof TFile && f.extension === "md") files.push(f); else if (f instanceof TFolder) f.children.forEach(walk); };
    walk(folder);
    if (!files.length) { new Notice("No notes in that folder"); return; }
    if (files.length > 25 && !(await confirm(this.app, `Send ${files.length} notes to Agent Library?`, "Each note becomes (or updates) one document. API keys allow 20 writes per minute, so this can take a few minutes."))) return;
    await this.sendFiles(files, folder.parent?.path ?? "");
  }

  /** Send notes; their library folder is the push folder plus their path below `relativeTo`. */
  async sendFiles(files: TFile[], relativeTo: string) {
    let api: LibraryClient, writable: string[];
    const texts = new Map<TFile, string>();
    try {
      api = this.client();
      writable = (await api.projects()).filter((p) => p.access === "read_write").map((p) => p.id);
      if (!writable.length) throw new ApiError(403, "forbidden", "This API key can't write to any project. Create a read/write key under Connections → API keys.");
      for (const f of files) texts.set(f, await this.app.vault.read(f));
    } catch (e) { this.fail(e, true); return; }
    // Linked notes go back to their own document's project; only unlinked ones need the default (or a choice).
    let fallback: string | null = null;
    const needsDefault = files.some((f) => !targetProjectFor(texts.get(f)!, writable, ""));
    if (needsDefault) {
      try { fallback = await this.choosePushProject(api); } catch (e) { this.fail(e, true); return; }
      if (!fallback) return;
    }
    const counts: Record<string, number> = {};
    let lastUrl: string | undefined;
    for (const [i, file] of files.entries()) {
      if (files.length > 1) this.setStatus(`sending ${i + 1}/${files.length}…`);
      const rel = file.parent?.path ?? "";
      const relDir = relativeTo && rel.startsWith(relativeTo) ? rel.slice(relativeTo.length) : files.length > 1 ? rel : "";
      try {
        const projectId = targetProjectFor(texts.get(file)!, writable, fallback ?? "");
        const o = await this.sendOne(api, file, { projectId, folder: libraryFolder(this.settings.pushFolder, relDir) });
        counts[o.kind] = (counts[o.kind] ?? 0) + 1;
        if (o.kind !== "cancelled") lastUrl = o.url ?? lastUrl;
      } catch (e) {
        new Notice(`Agent Library: couldn't send "${file.basename}": ${msg(e)}`, 10_000);
        counts.failed = (counts.failed ?? 0) + 1;
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) break;
      }
    }
    this.setStatus("");
    const parts = Object.entries(counts).map(([k, n]) => `${n} ${k.replace("_", " ")}`);
    if (files.length === 1 && lastUrl && (counts.created || counts.updated || counts.unchanged || counts.pending_review)) {
      const copied = await copyText(lastUrl);
      new Notice(`Agent Library: ${parts.join(", ")}.${copied ? " Link copied." : ""}`);
    } else new Notice(`Agent Library: ${parts.join(", ")}`);
  }

  private async sendOne(api: LibraryClient, file: TFile, target: { projectId: string; folder: string }): Promise<PushOutcome> {
    const text = await this.app.vault.read(file);
    const prev = readLinkFields(text);
    const o = await pushNote({
      api,
      confirmOverwrite: ({ title, yourRevision, libraryRevision }) => confirm(this.app, `"${title}" changed in Agent Library`,
        `It was at version ${yourRevision} when you last sent it, and is at version ${libraryRevision} now. Replace it with this note? The library keeps every version, so you can restore the other one from its History.`, "Replace"),
      confirmRecreate: ({ title }) => confirm(this.app, `"${title}" isn't in Agent Library any more`,
        "It was moved to the trash, or this API key can no longer see it. Send this note as a new document?", "Send as new"),
    }, { title: file.basename, text, path: file.path, created: file.stat.ctime }, target);
    const fields = linkUpdate(target.projectId, o, typeof prev.revision === "number" && prev.project === target.projectId ? prev.revision : undefined);
    if (fields) {
      // Read-modify-write so typing during the request isn't lost.
      await this.app.vault.process(file, (current) => applyLink(current, fields));
      // An inbox note whose text is now published: record it as the mirror's own (only if it still holds
      // exactly what was sent), so the next library update doesn't keep it as a "(local edit)".
      if (o.kind === "created" || o.kind === "updated" || o.kind === "unchanged") {
        const st = this.settings.mirrors[target.projectId];
        if (st?.items[o.id]?.path === file.path) {
          await new InboxMirror(api, new ObsidianVault(this.app), target.projectId, st.root, st, () => this.saveSettings())
            .notePushed(o.id, o.revision, await sha256Hex(stripLinkFields(text)));
        }
      }
    }
    return o;
  }

  private async choosePushProject(api: LibraryClient): Promise<string> {
    const writable = (await api.projects()).filter((p) => p.access === "read_write");
    if (!writable.length) throw new ApiError(403, "forbidden", "This API key can't write to any project. Create a read/write key under Connections → API keys.");
    const preset = writable.find((p) => p.id === this.settings.pushProject);
    if (preset) return preset.id;
    if (writable.length === 1) return writable[0].id;
    const chosen = await new Promise<Project | null>((resolve) => new ProjectPicker(this.app, writable, resolve).open());
    return chosen?.id ?? "";
  }

  setStatus(s: string) { this.status.setText(s ? `Agent Library: ${s}` : ""); }

  private fail(e: unknown, show: boolean) {
    this.setStatus("sync failed");
    if (show) new Notice(`Agent Library: ${msg(e)}`, 10_000);
  }
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function copyText(s: string): Promise<boolean> {
  try { await globalThis.navigator?.clipboard?.writeText(s); return !!globalThis.navigator?.clipboard; } catch { return false; }
}

async function obsidianTransport(req: HttpRequest): Promise<HttpResponse> {
  // requestUrl bypasses CORS and works on desktop and mobile.
  const r = await requestUrl({ url: req.url, method: req.method, headers: req.headers, body: req.body, throw: false });
  const headers = Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status: r.status, headers, text: async () => r.text, bytes: async () => r.arrayBuffer };
}

class ObsidianVault implements VaultLike {
  private readonly app: App;
  constructor(app: App) { this.app = app; }
  private file(p: string) { const f = this.app.vault.getFileByPath(p); if (!f) throw new Error(`Missing file: ${p}`); return f; }
  private async ensureParent(p: string) {
    const dir = p.split("/").slice(0, -1).join("/");
    if (dir && !this.app.vault.getFolderByPath(dir)) {
      try { await this.app.vault.createFolder(dir); } catch (e) { if (!this.app.vault.getFolderByPath(dir)) throw e; }
    }
  }
  async exists(p: string) { return !!this.app.vault.getFileByPath(p); }
  async readText(p: string) { return this.app.vault.read(this.file(p)); }
  async readBinary(p: string) { return this.app.vault.readBinary(this.file(p)); }
  async writeText(p: string, t: string) {
    const f = this.app.vault.getFileByPath(p);
    if (f) await this.app.vault.modify(f, t); else { await this.ensureParent(p); await this.app.vault.create(p, t); }
  }
  async writeBinary(p: string, d: ArrayBuffer) {
    const f = this.app.vault.getFileByPath(p);
    if (f) await this.app.vault.modifyBinary(f, d); else { await this.ensureParent(p); await this.app.vault.createBinary(p, d); }
  }
  async rename(a: string, b: string) { await this.ensureParent(b); await this.app.fileManager.renameFile(this.file(a), b); }
  async trash(p: string) { await this.app.fileManager.trashFile(this.file(p)); }
}

class ProjectPicker extends SuggestModal<Project> {
  private picked = false;
  private readonly projects: Project[];
  private readonly done: (p: Project | null) => void;
  constructor(app: App, projects: Project[], done: (p: Project | null) => void) {
    super(app);
    this.projects = projects; this.done = done;
    this.setPlaceholder("Send to which Agent Library project?");
  }
  getSuggestions(q: string) { const s = q.toLowerCase(); return this.projects.filter((p) => p.title.toLowerCase().includes(s) || p.id.includes(s)); }
  renderSuggestion(p: Project, el: HTMLElement) { el.createDiv({ text: p.title }); el.createEl("small", { text: p.id, cls: "mod-muted" }); }
  onChooseSuggestion(p: Project) { this.picked = true; this.done(p); }
  // Obsidian calls onClose before onChooseSuggestion, so decide "cancelled" a tick later.
  onClose() { setTimeout(() => { if (!this.picked) this.done(null); }, 0); }
}

function confirm(app: App, title: string, body: string, ok = "Continue"): Promise<boolean> {
  return new Promise((resolve) => {
    const m = new Modal(app);
    let answered = false;
    const answer = (v: boolean) => { answered = true; resolve(v); m.close(); };
    m.setTitle(title);
    m.contentEl.createEl("p", { text: body });
    new Setting(m.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => answer(false)))
      .addButton((b) => b.setButtonText(ok).setCta().onClick(() => answer(true)));
    m.onClose = () => { if (!answered) resolve(false); };
    m.open();
  });
}

class AgentLibrarySettingTab extends PluginSettingTab {
  private projects: Project[] | null = null;
  private loadError = "";
  private readonly plugin: AgentLibraryPlugin;
  constructor(app: App, plugin: AgentLibraryPlugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl: el } = this;
    const s = this.plugin.settings;
    const save = () => this.plugin.saveSettings();
    el.empty();

    new Setting(el).setName("Connection").setHeading();
    new Setting(el).setName("Library URL")
      .setDesc("Your installation's MCP host, e.g. https://library-mcp.example.com (the same host agents use; not the app URL).")
      .addText((t) => t.setPlaceholder("https://library-mcp.example.com").setValue(s.baseUrl).onChange(async (v) => {
        s.baseUrl = v.trim(); this.projects = null; await save();
      }));
    new Setting(el).setName("API key")
      .setDesc("Create one under Connections → API keys: Read for the inbox; Read/write for projects you send notes to. Stored in Obsidian's secret storage on this device, not in the vault.")
      .addComponent((c) => new SecretComponent(this.app, c).setValue(s.apiKeySecret).onChange(async (v) => {
        s.apiKeySecret = v ?? ""; this.projects = null; await save();
      }));
    new Setting(el).setName("Check connection").addButton((b) => b.setButtonText(this.projects ? "Reload projects" : "Load projects").onClick(() => void this.load()));
    if (this.loadError) el.createEl("p", { text: this.loadError, cls: "mod-warning" });

    new Setting(el).setName("Agent inbox").setHeading();
    el.createEl("p", { cls: "setting-item-description", text: "A read-only copy of the projects you pick, kept in this vault and updated as agents write. Edit in the library (or send a changed note back): local edits to inbox files are kept as separate \"(local edit)\" copies, never overwritten." });
    new Setting(el).setName("Inbox folder").setDesc("Each project gets a subfolder here.")
      .addText((t) => t.setValue(s.inboxRoot).onChange(async (v) => { s.inboxRoot = v; await save(); }));
    new Setting(el).setName("Check for changes").addDropdown((d) => {
      for (const n of POLL_CHOICES) d.addOption(String(n), n === 0 ? "Only when I sync" : n === 1 ? "Every minute" : n === 60 ? "Every hour" : `Every ${n} minutes`);
      d.setValue(String(s.pollMinutes)).onChange(async (v) => { s.pollMinutes = Number(v); await save(); this.plugin.schedule(); });
    });
    const list = this.projects ?? s.inboxProjects.map((id) => ({ id, title: s.projectTitles[id] ?? id, access: "read" as const }));
    if (!list.length) el.createEl("p", { cls: "setting-item-description", text: "Load projects to choose which ones to mirror." });
    for (const p of list) {
      new Setting(el).setName(p.title).setDesc(p.id).addToggle((t) => t.setValue(s.inboxProjects.includes(p.id)).onChange(async (on) => {
        s.inboxProjects = on ? [...new Set([...s.inboxProjects, p.id])] : s.inboxProjects.filter((x) => x !== p.id);
        if (!on) delete s.mirrors[p.id]; // files stay; turning it back on adopts them again
        await save();
      }));
    }
    new Setting(el).setName("Sync now").addButton((b) => b.setButtonText("Sync").setCta().onClick(() => void this.plugin.syncNow(true)));

    new Setting(el).setName("Send to Agent Library").setHeading();
    new Setting(el).setName("Project").setDesc("Where new notes go. Notes you've sent before always update their own document.")
      .addDropdown((d) => {
        d.addOption("", "Ask each time");
        for (const p of (this.projects ?? []).filter((x) => x.access === "read_write")) d.addOption(p.id, p.title);
        if (s.pushProject && !this.projects) d.addOption(s.pushProject, s.projectTitles[s.pushProject] ?? s.pushProject);
        d.setValue(s.pushProject).onChange(async (v) => { s.pushProject = v; await save(); });
      });
    new Setting(el).setName("Folder").setDesc("Library folder for new notes (blank = project root). Sending a vault folder keeps its subfolders below this.")
      .addText((t) => t.setValue(s.pushFolder).onChange(async (v) => { s.pushFolder = v; await save(); }));
  }

  private async load() {
    this.loadError = "";
    try {
      normalizeBase(this.plugin.settings.baseUrl);
      this.projects = await this.plugin.client().projects();
      for (const p of this.projects) this.plugin.settings.projectTitles[p.id] = p.title;
      await this.plugin.saveSettings();
      if (!this.projects.length) this.loadError = "This key can't use any projects.";
    } catch (e) { this.projects = null; this.loadError = msg(e); }
    this.display();
  }
}
