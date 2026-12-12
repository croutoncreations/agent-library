import { getTextRange } from "../content-store.js";
import { HttpError } from "../util.js";
import { rtCursorEncode, rtEncodedSize } from "../reads/service.js";
import { U61_TOKEN, u61FoldToken } from "./unicode61.js";

const MAX_READ = 128 * 1024;
const encoder = new TextEncoder();
const size = text => encoder.encode(text).length;

// Re-read a partial final token and any outstanding phrase prefix on the
// next call. Only signed offsets and a term mask travel between requests.
function scan(text, final, forms, ordered, offset, previous, pin) {
  // rsNormalize limits all lexical modes to 16 terms before signing.
  if (!forms.length || forms.length > 16) throw new HttpError(400,"invalid_input","Expected 1-16 terms");
  const words = forms.map(f => ({exact:u61FoldToken(f.exact), prefixes:f.prefixes.map(u61FoldToken)}));
  const full = (1 << words.length) - 1;
  const spans = [], window = [];
  let seen = Number(previous?.[1] ?? 0), budget = 3072;
  const flags = previous?.[2] ?? "";
  let skip = flags.includes("s"), restart = text.length, oversized = flags.includes("o");
  const carried = Number(flags.split(":")[1] ?? 0);
  for (let i=0;i<carried;i++) window.push({word:words[i].exact,start:-1});
  function emit(start, end, mask) {
    // A negative start is a verified phrase prefix from a previous range.
    // The source span exceeds the response budget, so never quote a fragment.
    if (start < 0) { oversized = true; return; }
    // Include enough context to read the citation. Never split a surrogate
    // pair or let the context crowd out the next term.
    const left = Math.max(0,start-48), right = Math.min(text.length,end+48);
    const lo = left + Number(/[\uDC00-\uDFFF]/.test(text.charAt(left)));
    const hi = right - Number(/[\uD800-\uDBFF]/.test(text.charAt(right-1)));
    if (size(text.slice(lo,hi)) <= Math.min(180,budget)) { start = lo; end = hi; }
    const value = text.slice(start,end);
    const length = size(value);
    if (length > budget) { oversized = true; return; }
    const begin = offset + size(text.slice(0,start));
    const terms = forms.filter((_,i) => mask & (1 << i)).map(f => f.exact);
    spans.push({start:begin,end:begin+length,text:value,terms,
      ...(begin ? {read_cursor:rtCursorEncode(pin.project_id,pin.artifact_id,pin.revision,pin.sha256,begin)} : {})});
    seen |= mask;
    budget -= length;
  }
  for (const match of text.matchAll(U61_TOKEN)) {
    const start = match.index, end = start + match[0].length;
    if (skip && !start) { skip = !final && end === text.length; continue; }
    skip = false;
    if (!final && end === text.length) { restart = start; break; }
    const word = u61FoldToken(match[0]);
    if (ordered) {
      window.push({start,word});
      if (window.length > words.length) window.shift();
      if (window.length === words.length && words.every((q,i) => q.exact === window[i].word))
        emit(window[0].start,end,full);
    } else {
      let mask = 0;
      for (let i=0;i<words.length;i++) {
        if (seen & (1 << i)) continue;
        const term = words[i];
        if (word === term.exact || term.prefixes.some(p => word.startsWith(p))) mask |= 1 << i;
      }
      if (mask) emit(start,end,mask);
    }
    if (seen === full) return {status:"found",spans};
  }
  if (final) return {status:oversized ? "span_too_large" : seen ? "partial" : "no_verified_span",spans};
  let carry = 0;
  if (ordered) {
    // Retain only a suffix that can still complete the requested phrase.
    for (let n=Math.min(words.length-1,window.length);n>0;n--) {
      const suffix = window.slice(-n);
      if (suffix.every((t,i)=>t.word===words[i].exact)) {
        // Very long separator runs cannot fit one citation. Retain token
        // progress instead of repeatedly reading the same range.
        if (suffix[0].start < 0 || size(text.slice(suffix[0].start)) > 3072) carry = n;
        else restart = Math.min(restart,suffix[0].start);
        break;
      }
    }
  }
  if (!restart) {
    // A single unbroken token can exceed the read budget. Never interpret
    // its continuation as a new word or loop forever re-reading the prefix.
    restart = text.length;
    skip = true;
    carry = 0;
    // Skipping a giant token is independent of matching it. Only a
    // confirmed expanded prefix is evidence too large to quote.
    if (!ordered) {
      const prefix = u61FoldToken(text);
      if (words.some((word,i) => !(seen & (1 << i)) && word.prefixes.some(p => prefix.startsWith(p))))
        oversized = true;
    }
  }
  return {status:"continue",spans,after:[offset+size(text.slice(0,restart)),String(seen),(skip?"s":"")+(oversized?"o":"")+":"+carry],oversized};
}

export async function passage(ctx,a,forms,scope,kinds,previous,sign) {
  const pin = a.passage, offset = previous?.[0] ?? 0;
  const stale = () => new HttpError(409,"stale_revision","The selected head changed. Search again.");
  const length = MAX_READ;
  // Gate both the initial read and the response after R2 I/O. Keep unavailable
  // kinds and pending generations indistinguishable from missing artifacts.
  const select = async (inline) => {
    const sql = `SELECT a.kind,a.title,r.id,r.rev_no,r.sha256,r.size,r.body_key,k.indexed_bytes,
      ${inline ? "CASE WHEN r.body_key IS NULL THEN substr(CAST(r.body AS BLOB),?,?) END" : "NULL"} AS part,
      EXISTS(SELECT 1 FROM artifact_search_missing m WHERE m.id=a.id) AS gap
      FROM projects p JOIN artifacts a ON a.project_id=p.id
      JOIN revisions r ON r.id=a.head_revision_id AND r.artifact_id=a.id AND r.project_id=p.id AND r.rev_no=a.head_rev
      LEFT JOIN artifact_search_keys k ON k.artifact_id=a.id
      WHERE p.id=? AND a.id=? AND ${scope.sql} AND a.trashed_at IS NULL AND a.head_rev>0
      AND a.kind IN (SELECT value FROM json_each(?))
      AND (a.generation_id IS NULL OR EXISTS(SELECT 1 FROM publisher_generations pg
        WHERE pg.id=a.generation_id AND pg.publisher_id=a.publisher_id AND pg.state='committed'))`;
    const row = await ctx.env.DB.prepare(sql).bind(...(inline?[offset+1,length]:[]),pin.project_id,pin.artifact_id,
      ...scope.params,JSON.stringify(kinds)).first();
    if (!row) throw new HttpError(404,"not_found","Artifact not found");
    if (row.rev_no !== pin.revision || row.sha256 !== pin.sha256) throw stale();
    if (row.gap) throw new HttpError(503,"search_initializing","Search is rebuilding",{retry_after_seconds:60});
    return row;
  };
  const row = await select(a.match_mode !== "title");
  const out = {...pin,spans:[],next_cursor:null,bytes_read:0};
  if (a.match_mode === "title" && a.query !== row.title) return {...out,status:"no_verified_span"};
  if (a.match_mode === "title" || row.kind === "binary")
    return {...out,status:"title_only",title:row.title};
  if (row.indexed_bytes == null || row.indexed_bytes < 0) return {...out,status:"unavailable"};
  const take = Math.min(length,row.indexed_bytes-offset);
  if (take < 0) throw stale();
  let bytes;
  try {
    bytes = !take ? new Uint8Array() : row.body_key ? await getTextRange(ctx.env,row,offset,take) : new Uint8Array(row.part).subarray(0,take);
  } catch (e) {
    if (e?.code !== "blob_missing") throw e;
  }
  const live = await select(false);
  if (row.id !== live.id || row.indexed_bytes !== live.indexed_bytes || row.title !== live.title) throw stale();
  if (bytes?.length !== take) return {...out,status:"unavailable"};
  const final = offset+take === row.indexed_bytes;
  let text;
  try { text = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes,{stream:!final}); }
  catch { return {...out,status:"unavailable"}; }
  const {after,...result} = scan(text,final,forms,a.match_mode==="phrase",offset,previous,pin);
  const tail = row.indexed_bytes < row.size;
  if (tail && result.status === "no_verified_span") result.status = "prefix_exhausted";
  const response = {...out,...result,bytes_read:take,indexed_bytes:row.indexed_bytes,unsearched_tail:tail,
    next_cursor:after ? await sign(after) : null};
  if (rtEncodedSize(response,true,ctx.rpcIdBytes ?? 1024) > 65536)
    throw new HttpError(413,"passage_too_large","Reduce the number of query terms");
  return response;
}
