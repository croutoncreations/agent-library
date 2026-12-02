// The small slice of a vault the sync engine needs. ObsidianVault (in main.ts) implements it with
// app.vault/fileManager; tests use MemoryVault. Paths are vault-relative and already normalised.
export interface VaultLike {
  exists(path: string): Promise<boolean>;
  readText(path: string): Promise<string>;
  readBinary(path: string): Promise<ArrayBuffer>;
  /** Create or replace, creating parent folders. */
  writeText(path: string, text: string): Promise<void>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  /** Move a file, creating parent folders. The target must not exist. */
  rename(from: string, to: string): Promise<void>;
  /** Delete to the user's trash (never a hard delete). */
  trash(path: string): Promise<void>;
}

export class MemoryVault implements VaultLike {
  readonly files = new Map<string, string | ArrayBuffer>();
  readonly trashed: string[] = [];
  async exists(p: string) { return this.files.has(p); }
  async readText(p: string) { const v = this.must(p); return typeof v === "string" ? v : new TextDecoder().decode(v); }
  async readBinary(p: string) { const v = this.must(p); return typeof v === "string" ? new TextEncoder().encode(v).buffer as ArrayBuffer : v; }
  async writeText(p: string, t: string) { this.files.set(p, t); }
  async writeBinary(p: string, d: ArrayBuffer) { this.files.set(p, d.slice(0)); }
  async rename(a: string, b: string) {
    if (this.files.has(b)) throw new Error(`exists: ${b}`);
    this.files.set(b, this.must(a)); this.files.delete(a);
  }
  async trash(p: string) { this.must(p); this.files.delete(p); this.trashed.push(p); }
  private must(p: string) { const v = this.files.get(p); if (v === undefined) throw new Error(`missing: ${p}`); return v; }
}
