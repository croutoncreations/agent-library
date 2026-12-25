// Onboarding (docs/onboarding.md): where a new person is in getting set up, derived from real data so it is right on
// every device and never asks the person to tick anything off. Stored (table onboarding) only what can't be derived:
// when guided setup finished or was skipped, the welcome document, and the agents they said they use.
//
// Steps: a project exists; an agent is connected (OAuth connection or API key, live); an agent saved something (a
// version written through an agent, the welcome document doesn't count); a second agent is connected.
import { CLAUDE_CALLBACK } from "../oauth/callbacks.js";
import { requireHuman } from "../auth.js";
import { createMarkdown, createProject, getArtifact, saveMarkdown } from "../service.js";
import { personalWorkspaceId, visibleProjects } from "../tenancy.js";
import { HttpError, nowIso, randomId } from "../util.js";

export const WELCOME_TITLE = "Welcome to Agent Library";
const AGENT_KEYS = /^[a-z0-9-]{1,32}$/;
const MAX_AGENTS = 12;

async function stateRow(env, pid) {
  return env.DB.prepare("SELECT * FROM onboarding WHERE principal_id = ?").bind(pid).first();
}

/**
 * A person's setup progress, derived from real data: { steps: { project, agent, first_save, second_agent }, connections }.
 * Exported for the installation's onboarding emails (lifecycle.cron), which have no request context.
 */
export async function onboardingProgress(env, me, row, projects) {
  const now = Date.now();
  [row, projects] = await Promise.all([row === undefined ? stateRow(env, me) : row, projects ?? visibleProjects(env, me)]);
  const welcome = row?.welcome_artifact_id ?? "";
  // Projects the person can open (the same list as everywhere else), live connections they made (OAuth connections and
  // API keys) and versions written through an agent in those projects (not the welcome document).
  // One bound JSON array (json_each), so any number of projects stays within D1's 100 bound parameters.
  const visible = JSON.stringify(projects.map((p) => p.id));
  // Consent creates the row before OAuth finishes. Only an authenticated MCP request proves Claude reached us.
  const counts = await env.DB.prepare(`SELECT
      (SELECT created_at FROM oauth_connections WHERE COALESCE(created_by, owner_principal_id) = ? AND revoked_at IS NULL AND expires_at > ?
        AND redirect_uri = ? AND (last_used_at IS NOT NULL OR client_info IS NOT NULL)
        ORDER BY created_at DESC, id DESC LIMIT 1) AS claude_connected_at,
      (SELECT COUNT(*) FROM oauth_connections WHERE COALESCE(created_by, owner_principal_id) = ? AND revoked_at IS NULL AND expires_at > ?) AS oauth,
      (SELECT COUNT(*) FROM api_credentials WHERE COALESCE(created_by, owner_principal_id) = ? AND revoked_at IS NULL AND expires_at > ?) AS keys,
      (SELECT COUNT(*) FROM json_each(?)) AS projects,
      (SELECT COUNT(*) FROM (SELECT 1 FROM revisions WHERE project_id IN (SELECT value FROM json_each(?)) AND via_kind IN ('oauth','api_key','publisher','grant') AND artifact_id <> ? LIMIT 1)) AS agent_saves`)
    .bind(me, now, CLAUDE_CALLBACK, me, now, me, now, visible, visible, welcome).first();
  // The newest document an agent saved (for "Claude saved … Open it").
  const last = counts.agent_saves ? await env.DB.prepare(`SELECT r.project_id, r.artifact_id, r.via_label, a.title FROM revisions r JOIN artifacts a ON a.id = r.artifact_id
      WHERE r.project_id IN (SELECT value FROM json_each(?)) AND r.via_kind IN ('oauth','api_key','publisher','grant') AND r.artifact_id <> ? AND a.trashed_at IS NULL ORDER BY r.created_at DESC LIMIT 1`).bind(visible, welcome).first() : null;
  const connections = (counts?.oauth ?? 0) + (counts?.keys ?? 0);
  const steps = {
    project: (counts?.projects ?? 0) > 0,
    agent: connections > 0,
    first_save: (counts?.agent_saves ?? 0) > 0,
    second_agent: connections > 1,
  };
  const lastSave = last ? { project_id: last.project_id, artifact_id: last.artifact_id, title: last.title, agent: last.via_label } : null;
  return { steps, connections, lastSave, claudeConnectedAt: counts.claude_connected_at ?? null };
}

/** How the account was created (signup_sources): guided setup is for direct sign-ups that weren't invited. */
async function signupKind(env, me) {
  const r = await env.DB.prepare("SELECT surface, invited, client_name FROM signup_sources WHERE principal_id = ?").bind(me).first().catch(() => null);
  return r ? { surface: r.surface, invited: !!r.invited, client_name: r.client_name ?? null } : null;
}

/** The installation's connector directory listings (CONNECTOR_DIRECTORY_LINKS, JSON {"claude": "https://…"}). */
export function directoryLinks(env) {
  let o = {};
  try { o = env.CONNECTOR_DIRECTORY_LINKS ? JSON.parse(env.CONNECTOR_DIRECTORY_LINKS) : {}; } catch { console.error("connector_directory_links_invalid"); return {}; }
  const out = {};
  for (const [k, v] of Object.entries(o && typeof o === "object" ? o : {})) if (/^[a-z0-9-]{1,32}$/.test(k) && typeof v === "string" && /^https:\/\/[a-z0-9.-]+(\/[A-Za-z0-9._~%/?&=+-]*)?$/.test(v) && v.length <= 300) out[k] = v;
  return out;
}

/** Progress for the signed-in person (derived), plus the stored choices. */
export async function onboardingStatus(ctx) {
  requireHuman(ctx);
  // The independent reads run together (this is on the first screen a new person sees, and it's polled).
  const [row, signup, projects] = await Promise.all([stateRow(ctx.env, ctx.principal.id), signupKind(ctx.env, ctx.principal.id), visibleProjects(ctx.env, ctx.principal.id)]);
  const { steps, connections, lastSave, claudeConnectedAt } = await onboardingProgress(ctx.env, ctx.principal.id, row, projects);
  let agents = [];
  try { agents = JSON.parse(row?.agents ?? "[]"); } catch {}
  return {
    steps, connections, last_save: lastSave, claude_connected_at: claudeConnectedAt,
    signup,
    // Guided setup opens by itself once: a direct (not invited) sign-up with nothing set up yet. Opening it creates the
    // starter project, which ends this, so Home never sends the person back on later visits. Everyone else sees the Home setup card until they're done or dismiss it.
    guided: !!signup && signup.surface === "app" && !signup.invited && !row?.setup_done_at && !row?.dismissed_at && connections === 0 && !steps.project && !row?.welcome_project_id,
    directory: directoryLinks(ctx.env),
    done: Object.values(steps).every(Boolean),
    setup_done: !!row?.setup_done_at, dismissed: !!row?.dismissed_at,
    agents: Array.isArray(agents) ? agents : [],
    welcome: row?.welcome_artifact_id ? { project_id: row.welcome_project_id, artifact_id: row.welcome_artifact_id } : null,
  };
}

async function upsert(env, pid, cols) {
  const keys = Object.keys(cols);
  await env.DB.prepare(`INSERT INTO onboarding (principal_id, ${keys.join(", ")}, updated_at) VALUES (?, ${keys.map(() => "?").join(", ")}, ?)
    ON CONFLICT (principal_id) DO UPDATE SET ${keys.map((k) => `${k} = excluded.${k}`).join(", ")}, updated_at = excluded.updated_at`).bind(pid, ...keys.map((k) => cols[k]), nowIso()).run();
}

/** Save choices: { agents?: [keys], setup_done?: true, dismissed?: true }. */
export async function updateOnboarding(ctx, input) {
  requireHuman(ctx);
  const cols = {};
  if (input?.agents !== undefined) {
    if (!Array.isArray(input.agents) || input.agents.length > MAX_AGENTS || !input.agents.every((a) => typeof a === "string" && AGENT_KEYS.test(a)))
      throw new HttpError(400, "invalid_input", "agents must be a short list of agent keys");
    cols.agents = JSON.stringify([...new Set(input.agents)]);
  }
  if (input?.setup_done === true) cols.setup_done_at = nowIso();
  if (input?.dismissed === true) cols.dismissed_at = nowIso();
  if (!Object.keys(cols).length) throw new HttpError(400, "invalid_input", "Nothing to update");
  await upsert(ctx.env, ctx.principal.id, cols);
  return onboardingStatus(ctx);
}

/** The welcome document's Markdown: an intro and the setup steps as a checklist, ticked from real progress. */
export function welcomeMarkdown(steps, { appUrl = "", mcpUrl = "" } = {}) {
  const box = (on) => (on ? "[x]" : "[ ]");
  const setup = appUrl ? `${appUrl}/#/welcome` : "#/welcome";
  return `# ${WELCOME_TITLE}

Agent Library is one home for everything your agents make. Every save is a new version with the agent's name on it, so you can see who changed what, compare versions and put any version back. You decide which projects each agent can read or edit.

This document is your setup checklist. It ticks itself off as you go.

## Get set up

- ${box(steps.project)} Create your first project (done: this one, **Agent Artifacts**)
- ${box(steps.agent)} Connect your first agent ([set up an agent](${setup}))
- ${box(steps.first_save)} Have an agent save its first document (try: "Save a short note called Hello to my Agent Library")
- ${box(steps.second_agent)} Connect a second agent, then ask it to read what the first one saved

## Good to know

- **Agents only see what you share.** Change an agent's projects or disconnect it any time under Connections.
- **Nothing is lost.** Every version is kept. Open a document's History to compare versions or restore one.
- **Agents can't overwrite each other.** A save based on an old version is refused, so the agent re-reads and merges first.
${mcpUrl ? `- **Connect any MCP agent** with this address: \`${mcpUrl}/mcp\`\n` : ""}
You can move this document to Trash whenever you like. It won't come back.
`;
}

/**
 * Create the starter project ("Agent Artifacts") and the welcome document for a person who has no projects yet.
 * Idempotent: a second call returns what the first made. Returns { project_id, artifact_id }.
 */
export async function startOnboarding(ctx, { projectTitle = "Agent Artifacts", appUrl = "", mcpUrl = "" } = {}) {
  requireHuman(ctx);
  const env = ctx.env, me = ctx.principal.id;
  const row = await stateRow(env, me);
  if (row?.welcome_artifact_id) return { project_id: row.welcome_project_id, artifact_id: row.welcome_artifact_id };
  const wsId = personalWorkspaceId(me);
  // Progress for the welcome checklist doesn't depend on the starter project (its box is ticked anyway), so it's read
  // while the project is made rather than after (this runs behind the agent picker; each D1 round trip counts).
  const progress = onboardingProgress(env, me);
  progress.catch(() => {});
  // Reuse the person's starter project if it exists (a retry after a partial failure), else make it. Two concurrent
  // starts both pass the check above, so creating it is claimed first (welcome_project_id = 'claim:<token>', set only
  // when empty or a claim older than a minute): only the claimant creates the project, the other waits for its id.
  let pid = row?.welcome_project_id ?? null;
  if (!pid || pid.startsWith("claim:")) {
    const claim = "claim:" + randomId("c", 12);
    // The row and the claim in one batch (one round trip; a batch runs as a single transaction).
    const [, won] = await env.DB.batch([
      env.DB.prepare("INSERT INTO onboarding (principal_id, updated_at) VALUES (?, ?) ON CONFLICT (principal_id) DO NOTHING").bind(me, nowIso()),
      env.DB.prepare(`UPDATE onboarding SET welcome_project_id = ?, updated_at = ? WHERE principal_id = ?
        AND (welcome_project_id IS NULL OR (welcome_project_id LIKE 'claim:%' AND updated_at < ?))`).bind(claim, nowIso(), me, new Date(Date.now() - 60e3).toISOString())]);
    if ((won.meta?.changes ?? 0) === 1) {
      // A claim whose project was made but never recorded (a cut-off request) left it behind: reuse it, never make a
      // second. The starter project is the person's first project, named projectTitle, in their own workspace.
      const left = await env.DB.prepare("SELECT id FROM projects WHERE workspace_id = ? AND title = ? AND deleted_at IS NULL ORDER BY created_at LIMIT 1").bind(wsId, String(projectTitle).slice(0, 200)).first();
      pid = left?.id ?? (await createProject(ctx, { title: String(projectTitle).slice(0, 200), workspace_id: wsId })).id;
      await upsert(env, me, { welcome_project_id: pid });
    } else {
      for (let i = 0; i < 50; i++) { pid = (await stateRow(env, me))?.welcome_project_id; if (pid && !pid.startsWith("claim:")) break; await new Promise((r) => setTimeout(r, 100)); }
      if (!pid || pid.startsWith("claim:")) throw new HttpError(409, "conflict", "Setup is already being started; try again in a moment");
      const again = await stateRow(env, me);
      if (again?.welcome_artifact_id) return { project_id: again.welcome_project_id, artifact_id: again.welcome_artifact_id };
    }
  }
  const { steps } = await progress;
  const made = await createMarkdown(ctx, pid, { title: WELCOME_TITLE, body: welcomeMarkdown({ ...steps, project: true }, { appUrl, mcpUrl }) }, "onboarding-welcome:" + me);
  const artId = made.body?.artifact_id;
  if (!artId) throw new HttpError(500, "internal", "Welcome document was not created");
  await upsert(env, me, { welcome_project_id: pid, welcome_artifact_id: artId });
  return { project_id: pid, artifact_id: artId };
}

/**
 * Bring the welcome document's checklist up to date (a new version only when a box changes). Best effort: a trashed,
 * deleted or person-edited document is left alone (the person owns it once they've changed it).
 */
export async function refreshWelcome(ctx, { appUrl = "", mcpUrl = "" } = {}, status) {
  requireHuman(ctx);
  // The caller's onboardingStatus (GET /api/onboarding already has it) saves working it out twice.
  status = status ?? await onboardingStatus(ctx);
  const row = status.welcome ? { welcome_project_id: status.welcome.project_id, welcome_artifact_id: status.welcome.artifact_id } : null;
  if (!row?.welcome_artifact_id) return { updated: false };
  let doc;
  try { doc = await getArtifact(ctx, row.welcome_project_id, row.welcome_artifact_id); } catch { return { updated: false }; }
  if (doc.artifact?.trashed_at) return { updated: false };
  const steps = { ...status.steps, project: true };
  // Only documents still in their generated form are rewritten (any generated checklist state counts as unchanged).
  const states = [];
  for (const a of [false, true]) for (const b of [false, true]) for (const c of [false, true]) states.push(welcomeMarkdown({ project: true, agent: a, first_save: b, second_agent: c }, { appUrl, mcpUrl }));
  if (!states.includes(doc.body)) return { updated: false };
  const next = welcomeMarkdown(steps, { appUrl, mcpUrl });
  if (next === doc.body) return { updated: false };
  await saveMarkdown(ctx, row.welcome_project_id, row.welcome_artifact_id, { expected_revision: doc.revision.rev, body: next, change_note: "Setup checklist updated" }, "onboarding-refresh:" + randomId("k", 9));
  return { updated: true };
}

// ---------- Onboarding emails (the installation sends them through lifecycle.cron; core keeps the state) ----------

/**
 * People who might be due an onboarding email: accounts created in the last `days` days (signup_sources) that haven't
 * turned the emails off, oldest first. Each comes with progress and which emails were already sent or skipped.
 */
export async function onboardingEmailCandidates(env, { days = 14, limit = 50, finished = 5 } = {}) {
  const since = new Date(Date.now() - days * 864e5).toISOString();
  // Accounts whose whole sequence is recorded (`finished` emails) drop out in SQL, so they can't crowd out new ones.
  const r = await env.DB.prepare(`SELECT s.principal_id, s.created_at, s.surface, s.invited, s.client_name, p.email, o.emails_sent, o.agents
      FROM signup_sources s JOIN principals p ON p.id = s.principal_id LEFT JOIN onboarding o ON o.principal_id = s.principal_id
      WHERE s.created_at >= ? AND p.email IS NOT NULL AND o.emails_off_at IS NULL AND json_array_length(COALESCE(o.emails_sent, '[]')) < ?
      ORDER BY s.created_at LIMIT ?`).bind(since, finished, limit).all();
  const out = [];
  for (const x of r.results) {
    let sent = [], agents = [];
    try { sent = JSON.parse(x.emails_sent ?? "[]"); } catch {}
    try { agents = JSON.parse(x.agents ?? "[]"); } catch {}
    // One person's failure (a query error) never stops the others.
    let progress;
    try { progress = await onboardingProgress(env, x.principal_id); } catch (e) { console.error("onboarding_progress_failed", e?.name ?? "Error"); continue; }
    out.push({ principal_id: x.principal_id, email: x.email, created_at: x.created_at, surface: x.surface, invited: !!x.invited, client_name: x.client_name, sent, agents, steps: progress.steps, last_save: progress.lastSave });
  }
  return out;
}

/**
 * Claim an email for sending (or record it skipped): true only for the one caller that recorded it, so overlapping
 * cron runs can never both send it.
 */
export async function markOnboardingEmail(env, principalId, key) {
  if (!/^[a-z0-9_-]{1,32}$/.test(key)) throw new Error("bad email key");
  await env.DB.prepare("INSERT INTO onboarding (principal_id, updated_at) VALUES (?, ?) ON CONFLICT (principal_id) DO NOTHING").bind(principalId, nowIso()).run();
  const r = await env.DB.prepare(`UPDATE onboarding SET emails_sent = json_insert(emails_sent, '$[#]', ?), updated_at = ?
      WHERE principal_id = ? AND NOT EXISTS (SELECT 1 FROM json_each(onboarding.emails_sent) WHERE value = ?)`).bind(key, nowIso(), principalId, key).run();
  return (r.meta?.changes ?? 0) === 1;
}

/** The person's unsubscribe token (made on first use). It can only turn onboarding emails off. */
export async function onboardingEmailToken(env, principalId) {
  const row = await stateRow(env, principalId);
  if (row?.email_token) return row.email_token;
  // Set only while still empty, then read back: overlapping first uses all return the one stored token.
  const t = randomId("unsub", 24);
  await env.DB.prepare("INSERT INTO onboarding (principal_id, updated_at) VALUES (?, ?) ON CONFLICT (principal_id) DO NOTHING").bind(principalId, nowIso()).run();
  await env.DB.prepare("UPDATE onboarding SET email_token = ?, updated_at = ? WHERE principal_id = ? AND email_token IS NULL").bind(t, nowIso(), principalId).run();
  const stored = (await stateRow(env, principalId))?.email_token;
  if (!stored) throw new Error("onboarding email token not stored");
  return stored;
}

/** Turn onboarding emails off for the token's owner. Returns true when the token was known. */
export async function onboardingEmailsOff(env, token) {
  if (typeof token !== "string" || !/^unsub_[A-Za-z0-9_-]{32}$/.test(token)) return false;
  const r = await env.DB.prepare("UPDATE onboarding SET emails_off_at = COALESCE(emails_off_at, ?), updated_at = ? WHERE email_token = ?").bind(nowIso(), nowIso(), token).run();
  return (r.meta?.changes ?? 0) > 0;
}

/**
 * For connection_info: a short note an agent can pass on while the person's library is new (no agent has saved
 * anything yet in the projects this connection can use). null once there's content. Plain text, no links.
 */
export async function gettingStarted(env, projects, { titles = true } = {}) {
  const ids = (projects ?? []).map((p) => p.id).filter(Boolean).slice(0, 50);
  if (!ids.length) return "This connection has no projects yet. Ask the person to share a project with you in Agent Library (Connections), then check again.";
  const any = await env.DB.prepare(`SELECT 1 AS x FROM revisions WHERE project_id IN (${ids.map(() => "?").join(",")}) AND via_kind IN ('oauth','api_key','publisher','grant') LIMIT 1`).bind(...ids).first();
  if (any) return null;
  const writable = (projects ?? []).filter((p) => p.can_write).map((p) => p.title);
  return `This library is new: no agent has saved anything here yet. ${writable.length ? `When it fits the conversation, offer once to save something useful from it (a plan, notes or a draft) to ${titles ? `"${String(writable[0]).slice(0, 80).replace(/["\r\n]/g, " ")}"` : "a project you can edit (see list_projects)"} as a first document, with a short change note, so their other agents and devices can use it. Only save after they say yes.` : "You have read access only; tell the person what you can see."} Other agents the person connects can then read and build on it.`;
}
