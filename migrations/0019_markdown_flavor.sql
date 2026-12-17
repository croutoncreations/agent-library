-- Optional Obsidian syntax per project (docs/obsidian-markup.md, build-markdown-flavor.mjs). Additive and retry-safe:
-- one new table, no change to existing tables. No row = standard Markdown. The previous Worker never reads it, so a
-- rollback renders every project as standard Markdown again; the setting comes back with the newer Worker.
CREATE TABLE IF NOT EXISTS project_markdown_settings (
  project_id TEXT PRIMARY KEY,
  flavor TEXT NOT NULL CHECK (flavor IN ('standard','obsidian')),
  updated_at TEXT NOT NULL
);
