// Device-code login for the REST CLI. The CLI generates its own API key and sends
// only its SHA-256 here; approval registers that hash. No bearer token is ever
// returned to a browser or stored in the authorization request.
import { createDeviceKey } from '../api/credentials.js';
import { rateLimit, requireHuman } from '../auth.js';
import { originFor, watchedBrands } from '../oauth/server.js';
import { HttpError, json, nowMs, randomId, readTextCapped, sha256Hex } from '../util.js';
const TTL = 600, CODE = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/;
const normalizeCode = (v) => typeof v === 'string' ? v.toUpperCase().replace(/\s/g, '') : '';
async function input(req) {
  if (!req.headers.get('content-type')?.startsWith('application/json')) throw new HttpError(415,'unsupported_media_type','Use application/json');
  const raw = await readTextCapped(req, 4096);
  if (raw === null) throw new HttpError(413,'too_large','Request is too large');
  try { const b=JSON.parse(raw); if (!b || typeof b!=='object' || Array.isArray(b)) throw 0; return b; }
  catch { throw new HttpError(400,'invalid_json','Body must be a JSON object'); }
}
const publicError = (code, message, extra={}) => json({error:{code,message,...extra}},400,{'cache-control':'no-store'});
export async function handleDevicePublic(req, env, path) {
  if (req.method !== 'POST') throw new HttpError(405,'method_not_allowed','Use POST');
  if (req.headers.has('cookie') || req.headers.has('origin')) throw new HttpError(400,'invalid_request','Use the CLI, not a browser, for this endpoint');
  const ip=req.headers.get('cf-connecting-ip') ?? 'local';
  await rateLimit(env,'cli-device:'+(path.endsWith('/poll')?'poll:':'start:')+ip,path.endsWith('/poll') ? 120 : (/^[1-9][0-9]{0,3}$/.test(env.RATE_CLI_STARTS_PER_MIN ?? '') ? Number(env.RATE_CLI_STARTS_PER_MIN) : 10));
  const b=await input(req);
  if (path.endsWith('/poll')) {
    if (typeof b.device_code!=='string' || !/^dvc_[A-Za-z0-9_-]{43}$/.test(b.device_code)) throw new HttpError(400,'invalid_input','Invalid device code');
    const hash=await sha256Hex(b.device_code);
    const d=await env.DB.prepare('SELECT * FROM cli_device_requests WHERE device_hash = ?').bind(hash).first();
    if (!d || d.expires_at <= nowMs()) return publicError('expired_token','Sign-in expired; start again');
    if (d.status==='denied') return publicError('access_denied','Sign-in was cancelled');
    if (d.status==='approved') {
      const k=await env.DB.prepare(`SELECT k.id,k.expires_at,p.email FROM api_credentials k JOIN principals p ON p.id=k.created_by WHERE k.id=? AND k.revoked_at IS NULL AND k.expires_at>?`).bind(d.credential_id,nowMs()).first();
      if (!k) return publicError('access_denied','The connection is no longer active');
      return json({status:'approved',account:{email:k.email},credential:{id:k.id,expires_at:new Date(k.expires_at).toISOString()}},200,{'cache-control':'no-store'});
    }
    const changed=await env.DB.prepare(`UPDATE cli_device_requests SET last_poll_at=? WHERE id=? AND status='pending' AND last_poll_at + poll_interval * 1000 <= ?`).bind(nowMs(),d.id,nowMs()).run();
    if (!changed.meta.changes) {
      await env.DB.prepare(`UPDATE cli_device_requests SET poll_interval=MIN(poll_interval+5,60),last_poll_at=? WHERE id=? AND status='pending'`).bind(nowMs(),d.id).run();
      return publicError('slow_down','Poll less frequently',{interval:Math.min(d.poll_interval+5,60)});
    }
    return publicError('authorization_pending','Waiting for browser approval',{interval:d.poll_interval});
  }
  if (typeof b.token_hash!=='string' || !/^[0-9a-f]{64}$/.test(b.token_hash)) throw new HttpError(400,'invalid_input','token_hash must be a lowercase SHA-256');
  const r=await startRequest(env,{tokenHash:b.token_hash,email:accountEmail(b.email),ip});
  const uri=originFor(env.APP_HOST)+'/#/cli';
  return json({device_code:r.device,user_code:r.code,verification_uri:uri,verification_uri_complete:uri+'/'+r.code,expires_in:TTL,interval:5},201,{'cache-control':'no-store'});
}
/** The optional "sign in as" email of a request: null when absent; 400 when malformed. */
export function accountEmail(raw) {
  const email = raw === undefined || raw === null || raw === '' ? null : typeof raw==='string' ? raw.trim().toLowerCase() : '';
  if (email!==null && (!/^[^\s@]{1,64}@[^\s@]{1,189}$/.test(email) || email.length>254)) throw new HttpError(400,'invalid_input','Invalid account email');
  return email;
}
/** Stores a pending request for an API key's hash. clientName marks an agent connect request (cli/agent-connect.js). */
export async function startRequest(env, { tokenHash, email, ip, clientName = null, ttl = TTL }) {
  const bytes=crypto.getRandomValues(new Uint8Array(8)), alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code=Array.from(bytes,x=>alphabet[x%32]).join(''); code=code.slice(0,4)+'-'+code.slice(4);
  const device=randomId('dvc',32), at=nowMs();
  await env.DB.prepare(`INSERT INTO cli_device_requests(id,device_hash,user_hash,token_hash,expected_email,created_ip,created_at,expires_at,client_name) VALUES(?,?,?,?,?,?,?,?,?)`).bind(randomId('dreq'),await sha256Hex(device),await sha256Hex(code),tokenHash,email,ip.slice(0,64),at,at+ttl*1000,clientName).run();
  return { device, code, expiresAt: at+ttl*1000 };
}
export async function deviceAction(ctx, codeRaw, action, body={}) {
  requireHuman(ctx);
  const code=normalizeCode(codeRaw);
  if (!CODE.test(code)) throw new HttpError(400,'invalid_input','Enter the code shown by your CLI');
  const d=await ctx.env.DB.prepare('SELECT * FROM cli_device_requests WHERE user_hash=?').bind(await sha256Hex(code)).first();
  if (!d || d.expires_at<=nowMs()) throw new HttpError(410,'expired_token','This sign-in expired; start again in the CLI');
  if (d.status!=='pending') throw new HttpError(409,'request_consumed','This sign-in was already decided');
  const email=await ctx.env.DB.prepare('SELECT email FROM principals WHERE id=?').bind(ctx.principal.id).first('email');
  if (d.expected_email && d.expected_email!==String(email).toLowerCase()) throw new HttpError(409,'wrong_account','Sign in to the account requested by your CLI');
  // client_name: an agent connect request (the name the agent gave itself; unverified). null: the CLI.
  if (action==='read') return {status:d.status,code,account:{email},client_name:d.client_name ?? null,claims_brands:d.client_name ? watchedBrands(d.client_name).map((w)=>w.brand) : [],requester:{ip:d.created_ip,created_at:new Date(d.created_at).toISOString()},expires_at:new Date(d.expires_at).toISOString()};
  if (action==='deny') {
    await ctx.env.DB.prepare(`UPDATE cli_device_requests SET status='denied' WHERE id=? AND status='pending'`).bind(d.id).run();
    return {status:'denied'};
  }
  if (body.confirm_code!==true) throw new HttpError(400,'code_confirmation_required','Confirm that this code matches your CLI');
  return createDeviceKey(ctx,body,d);
}
export async function cleanupDeviceRequests(env, limit=5000) {
  // An approved agent connect request stays while its key is live, so the agent can still ask its status
  // (cli/agent-connect.js); it goes once the key is revoked or expired. CLI requests go at expiry, as before.
  try { return await env.DB.prepare(`DELETE FROM cli_device_requests WHERE rowid IN (SELECT rowid FROM cli_device_requests d WHERE d.expires_at < ?
    AND NOT (d.client_name IS NOT NULL AND d.status = 'approved' AND EXISTS (SELECT 1 FROM api_credentials k WHERE k.id = d.credential_id AND k.revoked_at IS NULL AND k.expires_at > ?))
    ORDER BY d.expires_at LIMIT ?)`).bind(nowMs(),nowMs(),limit).run(); }
  catch (e) { console.error(JSON.stringify({event:'cli_device_cleanup_failed',message:String(e?.message ?? e).slice(0,200)})); }
}
