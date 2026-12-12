import { passage } from "./passages.js";
import { getTextPrefix, mapContent } from "../content-store.js";
import { appOrigin, artifactWebUrl, previewWebUrl } from "../links.js";
import { appConnectEnabled, db, rtReadAuthzSql } from "../service.js";
import { HttpError, nowMs, sha256Hex } from "../util.js";
import { addressLinks, resolveProjectRef } from "../paths.js";
import { U61_TOKEN, u61FoldToken } from "./unicode61.js";

// Ranked lexical search. See docs/ranked-search.md for semantics, rollout and live pagination.
const RS_SCHEMA = { type: "object", additionalProperties: false, required: ["query"], properties: {
  query: { type: "string", minLength: 1, maxLength: 200 },
  project_ids: { type: "array", maxItems: 20, items: { type: "string", maxLength: 110, description: "Project IDs or paths (workspace/project)" } },
  kind: { type: "string", enum: ["markdown", "html", "json", "csv", "binary"] },
  artifact_id: {type:"string",description:"Retrieve source evidence for one result. Repeat its query and mode, supply one project_ids entry, artifact_id, revision and sha256. Follow next_cursor for more bytes."},
  revision: {type:"integer",minimum:1}, sha256: {type:"string",pattern:"^[a-f0-9]{64}$"},
  match_mode: { type:"string", enum:["all","phrase","title"], description:"all requires every expanded term. phrase matches contiguous tokens without expansion. title equals the stored title including case and punctuation. Omit for ranked search with fallback." },
  projection: { type:"string", enum:["metadata","details"], description:"metadata skips excerpts and body reads. details includes the folder path and excerpt." },
  updated_after: { type: "string" }, updated_before: { type: "string" },
  limit: { type: "integer", minimum: 1, maximum: 50 }, cursor: { type: "string", maxLength: 512 }
} };
function rsQuery(params) {
  const out = {};
  for (const [k, v] of params) {
    if (!(k in RS_SCHEMA.properties) || k in out) throw new HttpError(400, "invalid_input", "Unknown or repeated search parameter");
    if (k === "revision" && !/^[1-9]\d*$/.test(v)) rsInvalid("Invalid revision");
    out[k] = k === "project_ids" ? v.split(",") : (k === "limit" || k === "revision") ? Number(v) : v;
  }
  return out;
}
// Reuse the shared read-authorization predicates, correlated to each candidate's project.
function rsScope(ctx) {
  const marker = {}, gate = rtReadAuthzSql(ctx, marker), params = [];
  let n = 0;
  const sql = gate.sql.replace(/\?/g, () => { const v = gate.params[n++]; if (v === marker) return "p.id"; params.push(v); return "?"; });
  return { sql, params };
}
// Light English word forms, applied to the query only (the index is unchanged): "planning", "plans" and "planned" all
// search plan*; "migration" and "migrated" search migrat*. ASCII words only; stems shorter than 4 letters are not used,
// so short words never widen into broad prefixes.
function rsStem(t) {
  if (!/^[a-z]+$/.test(t)) return null;
  const rules = [/(ments?)$/, /(ions?)$/, /(ings?)$/, /(ies)$/, /(ied)$/, /(ed)$/, /(?:[sxz]|ch|sh)(es)$/, /[^su](s)$/, /[^aeiou](y)$/, /(e)$/];
  for (const re of rules) {
    const m = t.match(re); if (!m) continue;
    let stem = t.slice(0, t.length - m[1].length);
    if (/e$/.test(stem) && m[1] !== "e" && stem.length > 4) stem = stem.slice(0, -1); // updates -> updat (update, updated, updating)
    if (/([bdfgmnprt])\1$/.test(stem) && stem.length > 4) stem = stem.slice(0, -1); // planned -> plan(n)
    return stem.length >= 4 && stem !== t ? stem : null;
  }
  return null;
}
// What a query word matches: the word itself, any word starting with it ("deploy" finds "deployment", a half-typed last
// word finds the whole word) or with its stem. All are lowercase letters, numbers and marks.
// A word of 4+ characters matches as a word start; the last word from 3 (it may be half-typed). Shorter words match whole.
function rsForms(t, last) {
  // Length as the index sees the word: combining marks are dropped there, so "a" plus marks is still one letter.
  const stem = rsStem(t), n = [...t.normalize("NFKD").replace(/\p{M}/gu, "")].length;
  const prefixes = stem ? [stem] : n >= 4 || (last && n >= 3) ? [t] : [];
  return { exact: t, prefixes };
}
const rsPhrase = (t) => '"' + t + '"';
function rsGroup(f) { return "(" + [rsPhrase(f.exact), ...f.prefixes.map((p) => rsPhrase(p) + "*")].join(" OR ") + ")"; }
// The FTS expressions are built only from words that are runs of letters, numbers and marks (rsNormalize), so they are
// inlined as SQL string literals: up to 16 words need about 50 expressions, beyond D1's 100 bound parameters.
function rsLit(expr) {
  if (!/^[\p{L}\p{N}\p{M} "*():{}A-Za-z]+$/u.test(expr)) rsInvalid("Unsupported characters in query");
  return "'" + expr.replace(/'/g, "''") + "'";
}
function rsInvalid(message) { throw new HttpError(400, "invalid_input", message); }
function rsNormalize(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) rsInvalid("Search arguments must be an object");
  for (const k of Object.keys(a)) if (!(k in RS_SCHEMA.properties)) rsInvalid("Unknown search parameter");
  if (typeof a.query !== "string" || a.query.length > 200 || !a.query.trim()) rsInvalid("query must contain 1-200 characters");
  const mode = a.match_mode;
  if (mode !== undefined && !["all","phrase","title"].includes(mode)) rsInvalid("Invalid match_mode");
  const query = mode === "title" ? a.query : a.query.normalize("NFC").trim().replace(/\s+/g, " ");
  const words = query.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) || [];
  const terms = mode === "title" ? [] : mode === "phrase" ? words : [...new Set(words)];
  if (mode !== "title" && (!terms.length || terms.length > 16)) rsInvalid("query must contain 1-16 words");
  const ids = a.project_ids === undefined ? null : a.project_ids;
  if (ids !== null && (!Array.isArray(ids) || ids.length > 20 || ids.some(x => typeof x !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(x)))) rsInvalid("project_ids must contain at most 20 project IDs");
  if (a.kind !== undefined && !RS_SCHEMA.properties.kind.enum.includes(a.kind)) rsInvalid("Invalid kind");
  if (a.projection !== undefined && !RS_SCHEMA.properties.projection.enum.includes(a.projection)) rsInvalid("Invalid projection");
  const limit = a.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) rsInvalid("limit must be 1-50");
  const dates = {};
  for (const k of ["updated_after", "updated_before"]) if (a[k] !== undefined) {
    if (typeof a[k] !== "string" || a[k].length > 40 || !/^\d{4}-\d\d-\d\dT/.test(a[k]) || !Number.isFinite(Date.parse(a[k]))) rsInvalid(k + " must be an ISO timestamp");
    dates[k] = new Date(a[k]).toISOString();
  }
  if (dates.updated_after && dates.updated_before && dates.updated_after >= dates.updated_before) rsInvalid("Invalid time range");
  let pin;
  if (a.artifact_id !== undefined || a.revision !== undefined || a.sha256 !== undefined) {
    if (ids?.length !== 1 || typeof a.artifact_id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(a.artifact_id) ||
        !Number.isSafeInteger(a.revision) || a.revision < 1 || typeof a.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.sha256) ||
        a.limit !== undefined || a.projection || a.kind || Object.keys(dates).length)
      rsInvalid("Passages require a single project, artifact_id, revision and sha256 without result filters");
    pin = {project_id:ids[0],artifact_id:a.artifact_id,revision:a.revision,sha256:a.sha256};
  }
  return { ...(pin ? {passage:pin,scanner:1} : {}), query, terms, project_ids: ids === null ? null : [...new Set(ids)].sort(), kind: a.kind ?? null, limit, ...dates, ...(mode ? {match_mode:mode,algorithm:1} : {}), ...(a.projection ? {projection:a.projection} : {}) };
}
// The installation-local signing key lives only in D1; pagination consumes no OAuth KV operations.
async function rsSearchState(env) {
  let state;
  try {
    state = await env.DB.prepare("SELECT ready, cursor_key FROM artifact_search_state WHERE id=1 AND NOT EXISTS(SELECT indexed_title FROM artifact_search_keys LIMIT 0)").first();
  } catch (err) {
    if (/no such (column|table)/i.test(err.message)) return null;
    throw err;
  }
  if (env.SEARCH_SCOPED === "0" && (!state?.ready || await env.DB.prepare("SELECT 1 FROM artifact_search_missing LIMIT 1").first())) return null;
  return state;
}
// Checking the migrated column with LIMIT 0 requires the right schema without
// reading document rows. Keep search failures isolated from unrelated tools.
export async function searchStatus(env) {
  try {
    const row = await env.DB.prepare("SELECT ready FROM artifact_search_state WHERE id=1 AND length(cursor_key)>0 AND NOT EXISTS(SELECT indexed_title FROM artifact_search_keys LIMIT 0)").first();
    return { ready: !!row?.ready, scoped_search: !!row && env.SEARCH_SCOPED !== "0" };
  } catch { return { ready:false, scoped_search:false }; }
}
async function rsReady(env) { return (await searchStatus(env)).ready; }
async function rsToolReady(env,msg) {
  if(msg.method!=="tools/list" && !(msg.method==="tools/call" && msg.params?.name==="search_artifacts")) return true;
  const status = await searchStatus(env);
  return status.scoped_search || status.ready;
}
function rsBase64(bytes) { return btoa(String.fromCharCode(...bytes)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,""); }
function rsUnbase64(s) { return Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/")), c=>c.charCodeAt(0)); }
async function rsSigningKey(secret) { return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), {name:"HMAC",hash:"SHA-256"}, false, ["sign","verify"]); }
async function rsCursorEncode(secret,binding,after,mode) {
  const payload=rsBase64(new TextEncoder().encode(JSON.stringify({b:binding,a:after,m:mode,e:nowMs()+900000})));
  const signature=await crypto.subtle.sign("HMAC",await rsSigningKey(secret),new TextEncoder().encode(payload));
  return "sc2."+payload+"."+rsBase64(new Uint8Array(signature));
}
async function rsCursorDecode(secret,binding,cursor) {
  const bad=()=>new HttpError(400,"invalid_cursor","Expired, invalid or mismatched search cursor; start again");
  if(typeof cursor!=="string" || cursor.length>512 || !/^sc2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) throw bad();
  try {
    const [,payload,sig]=cursor.split(".");
    if(!await crypto.subtle.verify("HMAC",await rsSigningKey(secret),rsUnbase64(sig),new TextEncoder().encode(payload))) throw bad();
    const v=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(rsUnbase64(payload)));
    if(v.b!==binding || (v.m!=="all" && v.m!=="some") || !Number.isSafeInteger(v.e) || v.e<=nowMs() || !Array.isArray(v.a) || v.a.length!==3 || !Number.isInteger(v.a[0]) || typeof v.a[1]!=="string" || v.a[1].length>40 || typeof v.a[2]!=="string" || v.a[2].length>64) throw bad();
    return { after: v.a, mode: v.m };
  }catch { throw bad(); }
}
// Excerpts come from at most this many leading characters of the indexed text. FTS5 snippet() costs the square of
// the matches in one document (minutes for a 1 MiB body of one repeated word), so it is not used.
const RS_EXCERPT_PREFIX_CHARS = 16384;
const RS_EXCERPT_TOKENS = 40;
/**
 * The window FTS5 snippet(…,40) would pick (centred on a match, or from a sentence start: +120 at the start of the
 * text, +100 elsewhere; 1000 per distinct word in the window, 1 per repeat), computed in linear time over a bounded
 * prefix. Matches beyond the prefix are not seen; then the excerpt is the start of the text, as for a title-only hit.
 */
function rsExcerpt(source, terms, prefixes = [], info = null) {
  // SQL substr() counts characters; a UTF-16 length within the prefix already means at most that many characters.
  const chars = source.length <= RS_EXCERPT_PREFIX_CHARS ? null : Array.from(source);
  const complete = !chars || chars.length <= RS_EXCERPT_PREFIX_CHARS;
  const text = complete ? source : chars.slice(0, RS_EXCERPT_PREFIX_CHARS).join("");
  // Tokens and terms exactly as the index sees them (unicode61.js), so a word matches here only if it matches there.
  const tokens = [...text.matchAll(U61_TOKEN)].map((m) => ({ start: m.index, end: m.index + m[0].length, word: m[0] }));
  if (!complete && tokens.length && tokens.at(-1).end === text.length) tokens.pop(); // may be cut mid-word
  const n = tokens.length, W = RS_EXCERPT_TOKENS, want = new Map(); // folded word -> [group, number of terms]
  for (const t of terms) {
    const parts = t.match(U61_TOKEN) ?? [];
    if (parts.length !== 1) { want.clear(); break; } // the index matches such a term as a phrase: show the start of the text
    const word = u61FoldToken(parts[0]), entry = want.get(word);
    // Terms that fold to one word always occur together: one entry weighted by their number scores the same.
    if (entry) entry[1]++; else want.set(word, [want.size, 1]);
  }
  const folded = new Map(), fold = (w) => { let f = folded.get(w); if (f === undefined) folded.set(w, f = u61FoldToken(w)); return f; };
  // Word forms (prefixes) count for the query word they came from: [folded prefix, that word's entry].
  const pre = [];
  if (want.size) for (const [term, list] of prefixes) {
    const parts = term.match(U61_TOKEN) ?? [], e = parts.length === 1 ? want.get(u61FoldToken(parts[0])) : null;
    if (e) for (const p of list) { const q = p.match(U61_TOKEN) ?? []; if (q.length === 1) pre.push([u61FoldToken(q[0]), e]); }
  }
  const entry = (w) => { const f = fold(w), e = want.get(f); if (e || !pre.length) return e; for (const [p, pe] of pre) if (f.startsWith(p)) return pe; return undefined; };
  const inst = []; // [position, group, weight], in position order like FTS5 instances
  if (want.size) tokens.forEach((t, p) => { const e = entry(t.word); if (e) inst.push([p, e[0], e[1]]); });
  const sentences = [0];
  if (inst.length) for (let p = 1; p < n; p++) { const gap = text.slice(tokens[p - 1].end, tokens[p].start); if (/[.:][ \t\r\n]+$/.test(gap)) sentences.push(p); }
  // Sliding window over instances for non-decreasing window starts.
  const slider = () => { let lo = 0, hi = 0, distinct = 0, total = 0; const count = new Array(want.size).fill(0);
    return (s) => {
      while (hi < inst.length && inst[hi][0] < s + W) { const [, g, w] = inst[hi]; if (count[g]++ === 0) distinct += w; total += w; hi++; }
      while (lo < hi && inst[lo][0] < s) { const [, g, w] = inst[lo]; if (--count[g] === 0) distinct -= w; total -= w; lo++; }
      return { score: distinct * 1000 + total - distinct, first: lo < hi ? inst[lo][0] : -1, last: lo < hi ? inst[hi - 1][0] + 1 : 0 };
    }; };
  const centred = slider(), fromSentence = slider();
  let best = 0, start = 0, j = 0;
  const docSize = complete ? n : Infinity;
  for (const [io] of inst) {
    const c = centred(io);
    if (c.score > best) { best = c.score; start = Math.max(0, Math.min(c.first - Math.floor((W - (c.last - c.first)) / 2), docSize - W)); }
    if (docSize > W) {
      while (j < sentences.length - 1 && sentences[j + 1] <= io) j++;
      if (sentences[j] < io) { const sc = fromSentence(sentences[j]).score + (sentences[j] === 0 ? 120 : 100); if (sc > best) { best = sc; start = sentences[j]; } }
    }
  }
  const endToken = start + W - 1;
  let out = start > 0 ? " … " + text.slice(tokens[start].start) : text;
  const cut = (start > 0 ? " … ".length - tokens[start].start : 0);
  if (info) info.match = inst.some(([i]) => i >= start && i <= endToken && tokens[i].end + cut <= 500);
  if (complete && endToken >= n - 1) return out.slice(0, 500);
  const last = tokens[Math.min(endToken, n - 1)];
  if (!last) return ""; // no complete word in the prefix: the caller shows the title
  return (out.slice(0, last.end + cut) + " … ").slice(0, 500);
}
async function searchArtifacts(ctx, args, transport = "api") {
  if (ctx.publisher) throw new HttpError(403, "forbidden", "Search is unavailable to publishers");
  // Project paths (<handle>/<slug>) become ids first; one that names nothing fails like an unknown id below.
  if (args && Array.isArray(args.project_ids) && args.project_ids.length <= 20 && args.project_ids.some((x) => typeof x === "string" && x.includes("/")))
    args = { ...args, project_ids: await Promise.all(args.project_ids.map((x) => typeof x === "string" && x.length <= 110 ? resolveProjectRef(ctx.env, x) : x)) };
  const a = rsNormalize(args), scope = rsScope(ctx);
  const searchState = await rsSearchState(ctx.env);
  if (!searchState?.cursor_key) throw new HttpError(503, "search_initializing", "Search is being prepared; the index is rebuilding in the background, retry shortly", {retry_after_seconds:60});
  const kinds = ["markdown", "html", ...(appConnectEnabled(ctx.env) ? ["json", "csv"] : []), ...(!ctx.oauthConnection || ctx.ftConn?.file_access === 1 ? ["binary"] : [])];
  if (a.kind && !kinds.includes(a.kind)) rsInvalid("kind is unavailable on this connection");
  const binding = await sha256Hex(JSON.stringify([ctx.principal.id, ctx.grant?.id ?? null, !!ctx.oauthConnection, !!ctx.apiCredential, kinds, a]));
  const resume = args.cursor === undefined ? null : await rsCursorDecode(searchState.cursor_key,binding,args.cursor);
  if (a.project_ids?.length === 0) return { results: [], ...(a.projection ? {incomplete_body:false} : {}), has_more: false, next_cursor: null, match: "all" };
  const metadata = a.projection === "metadata";
  const exactTitle = a.match_mode === "title", ordered = a.match_mode === "phrase";
  const forms = a.terms.map((t, i) => ordered ? {exact:t,prefixes:[]} : rsForms(t, i === a.terms.length - 1));
  if (a.passage) return passage(ctx,a,forms,scope,kinds,resume?.after,
    after => rsCursorEncode(searchState.cursor_key,binding,after,"all"));
  const groups = ordered ? [rsPhrase(a.terms.join(" "))] : forms.map(rsGroup);
  // Materialize permitted projects once per statement. Health and candidates share
  // the same live authorization, kind and time filters, even on the fallback pass.
  const projects = [scope.sql], params = [...scope.params];
  if (a.project_ids !== null) {
    projects.push("p.id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(a.project_ids));
  }
  const filters = ["a.trashed_at IS NULL", "a.head_rev>0", "a.kind IN (SELECT value FROM json_each(?))",
    "(a.generation_id IS NULL OR EXISTS(SELECT 1 FROM publisher_generations pg WHERE pg.id=a.generation_id AND pg.publisher_id=a.publisher_id AND pg.state='committed'))"];
  const values = [JSON.stringify(a.kind ? [a.kind] : kinds)];
  for (const [k, op] of [["updated_after", ">"], ["updated_before", "<"]]) if (a[k]) {
    filters.push(`a.updated_at ${op} ?`);
    values.push(a[k]);
  }
  const eligible = filters.join(" AND ");
  // Probe from artifacts_project into the migration's view by primary key. A bounded
  // sample of both sets lets the caller narrow explicitly without inferring health.
  // Single pass per allowed project. A gap takes precedence over a warning.
  const severity = a.projection ? `coalesce((SELECT max(CASE
      WHEN EXISTS(SELECT 1 FROM artifact_search_missing m WHERE m.id=a.id) THEN 2
      WHEN a.kind<>'binary' AND EXISTS(SELECT 1 FROM artifact_search_keys k INDEXED BY search_unverified
        WHERE k.artifact_id=a.id AND (k.indexed_bytes IS NULL OR k.indexed_bytes<0)) THEN 1
      ELSE 0 END) FROM artifacts a WHERE a.project_id=p.id AND ${eligible}),0)`
    : `2 * EXISTS(SELECT 1 FROM artifacts a WHERE a.project_id=p.id AND ${eligible}
        AND EXISTS(SELECT 1 FROM artifact_search_missing m WHERE m.id=a.id))`;
  let incompleteBody = false;
  const health = `allowed AS MATERIALIZED (
      SELECT p.id,p.title FROM projects p WHERE ${projects.join(" AND ")}
    ), health AS MATERIALIZED (
      SELECT p.id, ${severity} AS severity
      FROM allowed p
    ), status AS MATERIALIZED (
      SELECT max(severity=1) AS incomplete, count(*) AS permitted, coalesce(sum(severity=2),0) AS gaps,
        (SELECT json_group_array(id) FROM (SELECT id FROM health WHERE severity=2 ORDER BY id LIMIT 20)) AS rebuilding,
        (SELECT json_group_array(id) FROM (SELECT id FROM health WHERE severity<2 ORDER BY id LIMIT 20)) AS healthy
      FROM health
    )`;
  // Scores use only each document's own title and text (whether a word or the phrase occurs), never statistics over the
  // whole index such as BM25: documents a reader cannot see must not move the order of the ones they can.
  // A non-correlated IN (SELECT rowid … MATCH …) is evaluated once per query.
  const has = (expr) => `s.rowid IN (SELECT rowid FROM artifact_search WHERE artifact_search MATCH ${rsLit(expr)})`;
  const inTitle = exactTitle ? "1" : groups.map((g) => `(CASE WHEN ${has("title : " + g)} THEN 1 ELSE 0 END)`).join(" + ");
  const phrase = !ordered && a.terms.length > 1 ? `(CASE WHEN ${has(rsPhrase(a.terms.join(" ")))} THEN 30 ELSE 0 END)` : "0";
  const run = async (mode, after) => {
    const canFallback = !a.match_mode && !after && groups.length > 1;
    const all = exactTitle ? null : rsLit(groups.join(" AND ")), some = exactTitle ? null : rsLit(groups.join(" OR "));
    const source = (exactTitle
      ? "allowed p CROSS JOIN artifacts a INDEXED BY artifacts_exact_title ON a.project_id=p.id JOIN artifact_search_keys k ON k.artifact_id=a.id"
      : "artifact_search s JOIN artifact_search_keys k ON k.search_id=s.rowid JOIN artifacts a ON a.id=k.artifact_id JOIN allowed p ON p.id=a.project_id") + `
      JOIN revisions r ON r.id=a.head_revision_id AND r.artifact_id=a.id AND r.project_id=a.project_id AND r.rev_no=a.head_rev`;
    const current = `${eligible} AND k.revision_id=r.id AND k.sha256=r.sha256 AND k.indexed_title=a.title`;
    // Choose the mode in the same snapshot as health. EXISTS stops after the first
    // eligible all-word hit. An empty choice short-circuits FTS via CROSS JOIN.
    const choice = canFallback
      ? `CASE WHEN EXISTS(SELECT 1 FROM ${source} WHERE artifact_search MATCH ${all} AND ${current}) THEN 'all' ELSE 'some' END`
      : mode === "all" ? "'all'" : "'some'";
    const matched = exactTitle ? "1" : groups.map(g => `(CASE WHEN ${has(g)} THEN 1 ELSE 0 END)`).join(" + ");
    const sql = `WITH ${health}, choice AS MATERIALIZED (
      SELECT ${choice} AS mode FROM status WHERE gaps=0 ${a.project_ids ? "AND permitted=" + a.project_ids.length : ""}
    ), hits AS (
    SELECT a.id, a.project_id, p.title AS project_title, a.title, a.folder, a.kind, a.updated_at, r.rev_no, r.sha256, r.mime, r.size, k.indexed_bytes, r.id AS revision_id,
      choice.mode, (${inTitle}) AS title_words, CASE WHEN choice.mode='all' THEN ${a.terms.length} ELSE ${matched} END AS matched_words,
      ${phrase} AS phrase_bonus
    FROM choice CROSS JOIN ${source}
    WHERE ${exactTitle ? "a.title = ? COLLATE BINARY" : `artifact_search MATCH (CASE WHEN choice.mode='all' THEN ${all} ELSE ${some} END)`} AND ${current}
  ), scored AS (SELECT *, CASE WHEN title_words>0 THEN 'title' ELSE 'body' END AS matched_field,
      (CASE WHEN lower(title)=lower(?) THEN 1000 ELSE 0 END + matched_words*200 + CASE WHEN title_words=${ordered || exactTitle ? 1 : a.terms.length} THEN 100 ELSE 0 END
        + title_words*10 + phrase_bonus) AS score FROM hits
  ), page AS (SELECT * FROM scored ${after ? "WHERE score < ? OR (score = ? AND (updated_at < ? OR (updated_at = ? AND id > ?)))" : ""}
    ORDER BY score DESC, updated_at DESC, id ASC LIMIT ?)
  -- The index holds no text. Only the returned page reads (below) a bounded prefix of its current text for the excerpt:
  -- legacy inline bodies here, R2 text by a ranged read.
  SELECT status.incomplete, status.permitted, status.gaps, CASE WHEN status.gaps THEN status.rebuilding END AS rebuilding,
    CASE WHEN status.gaps THEN status.healthy END AS healthy, page.*${metadata ? "" : `, rv.body_key, CASE WHEN rv.body_key IS NULL AND page.kind<>'binary' THEN substr(rv.body,1,${RS_EXCERPT_PREFIX_CHARS + 1}) END AS inline_prefix`}
    FROM status LEFT JOIN page ON TRUE ${metadata ? "" : "LEFT JOIN revisions rv ON rv.id=page.revision_id"} ORDER BY page.score DESC, page.updated_at DESC, page.id ASC`;
    const tail = after ? [after[0], after[0], after[1], after[1], after[2]] : [];
    const rows = (await db(ctx).prepare(sql).bind(...params, ...values, ...(exactTitle ? [a.query] : []), ...(canFallback ? values : []), ...values, a.query, ...tail, a.limit + 1).all()).results;
    const state = rows[0]; // The status row survives zero hits.
    if (a.project_ids && state.permitted !== a.project_ids.length) throw new HttpError(404, "not_found", "Project not found");
    if (state.gaps) {
      // Project IDs are at most 64 ASCII slug characters. Also enforce the encoded
      // budget for imported rows in case a legacy identifier exceeds today's limit.
      const details = { retry_after_seconds: 60, rebuilding_projects: JSON.parse(state.rebuilding),
        healthy_projects: JSON.parse(state.healthy), rebuilding_truncated: state.gaps > 20,
        healthy_truncated: state.permitted - state.gaps > 20 };
      while (new TextEncoder().encode(JSON.stringify(details)).length > 8192) {
        if (details.rebuilding_projects.length) { details.rebuilding_projects.pop(); details.rebuilding_truncated = true; }
        else { details.healthy_projects.pop(); details.healthy_truncated = true; }
      }
      throw new HttpError(503, "search_initializing", "Search is rebuilding in this scope. Retry later or choose a ready project.", details);
    }
    incompleteBody = !!state.incomplete;
    return state.id == null ? [] : rows;
  };
  const rows = await run(resume?.mode ?? "all", resume?.after ?? null);
  const mode = rows[0]?.mode ?? resume?.mode ?? (!a.match_mode && groups.length > 1 ? "some" : "all");
  const origin = appOrigin(ctx.env.APP_HOST);
  const page = rows.slice(0, a.limit);
  // Excerpt sources: at most one ranged R2 read per R2-backed result, a few at a time. A missing object shows the title.
  const sources = metadata ? [] : await mapContent(page, async (r) => {
    if (r.kind === "binary" || r.indexed_bytes === -1) return "";
    if (!r.body_key) return r.inline_prefix ?? "";
    try { return await getTextPrefix(ctx.env, { body_key: r.body_key }, RS_EXCERPT_PREFIX_CHARS + 1); }
    catch (error) { if (error?.code === "blob_missing") return null; throw error; }
  });
  const results = page.map((r, n) => {
    const binary = r.kind === "binary", info = { match:false };
    const coverage = binary ? "title_only" : r.indexed_bytes == null ? "unknown" :
      r.indexed_bytes < 0 ? "unavailable" : r.indexed_bytes < r.size ? "prefix" : "full";
    const excerpt = metadata || binary ? "" : rsExcerpt(sources[n] ?? "", a.terms, a.terms.map((t, i) => [t, forms[i].prefixes]), info);
    const originLabel = sources[n] === null || coverage === "unavailable" ? "unavailable" :
      !excerpt ? "title" : info.match ? "match" : "opening";
    return {
    project_id: r.project_id, project_title: r.project_title, artifact_id: r.id, title: r.title, kind: r.kind,
    matched_field: r.matched_field, indexed_body: !binary && coverage !== "unavailable",
    ...(a.projection ? {folder:r.folder, coverage, indexed_bytes:binary ? 0 : r.indexed_bytes === -1 ? 0 : r.indexed_bytes} : {}),
    ...(metadata ? {} : {snippet:(excerpt || r.title).slice(0,500)}),
    ...(a.projection === "details" ? {excerpt_origin:originLabel} : {}),
    revision: r.rev_no, sha256: r.sha256, updated_at: r.updated_at, ...(ctx.principal?.kind === "human" && !ctx.oauthConnection && !ctx.apiCredential ? { mime: r.mime } : {}),
    web_url: origin ? artifactWebUrl(origin,r.project_id,r.id) + "?v=" + r.rev_no : null,
    preview_url: origin ? previewWebUrl(origin,r.project_id,r.id) + "?v=" + r.rev_no : null
    };
  });
  // Browser links use project paths (results are already limited to readable projects); before the size budget below.
  await addressLinks(ctx.env, { results }, new Set(results.map((r) => r.project_id)));
  const token = "x".repeat(512); // Conservative reservation for the signed cursor in both encoded copies.
  // match "some": no document had every word; these have some of them. highlight: words and word starts to mark.
  const out = { results, ...(a.projection ? {incomplete_body:incompleteBody} : {}), has_more: rows.length > a.limit, next_cursor: null, match: mode, highlight: [...new Set(forms.flatMap((f) => [f.exact, ...f.prefixes]))] };
  // Budget the complete duplicated JSON MCP envelope (including JSON escaping and the echoed ID), not just snippets.
  const wire = () => new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: "", result: { content: [{ type: "text", text: JSON.stringify({ ...out, next_cursor: token }) }], structuredContent: { ...out, next_cursor: token }, isError: false } })).length + (ctx.rpcIdBytes ?? 1024);
  while (results.length && wire() > 65536) { results.pop(); out.has_more = true; }
  if (out.has_more && results.length) {
    const last = rows[results.length-1];
    out.next_cursor = await rsCursorEncode(searchState.cursor_key,binding,[last.score,last.updated_at,last.id],mode);
  }
  return out;
}

export { RS_SCHEMA, rsQuery, rsReady, rsToolReady, searchArtifacts };
