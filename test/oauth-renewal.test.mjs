// Exercise the actual deployed bundle and OAuth provider with synthetic storage; no accounts or network.
import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
const dir=mkdtempSync(join(tmpdir(),'library-oauth-renewal-'));
after(()=>rmSync(dir,{recursive:true,force:true}));
const source=readFileSync(new URL('../src/index.js',import.meta.url),'utf8');
writeFileSync(join(dir,'bundle.mjs'),source.replace('import { WorkerEntrypoint } from "cloudflare:workers";','class WorkerEntrypoint {}')+'\nexport {servers,handleOAuthHost};\n');
const {servers,handleOAuthHost}=await import(join(dir,'bundle.mjs'));
class KV {
 rows=new Map();
 async get(k,options){const r=this.rows.get(k);if(!r||r.expiry&&r.expiry<=Date.now())return null;return options==='json'||options?.type==='json'?JSON.parse(r.value):r.value;}
 async put(k,value,options={}){this.rows.set(k,{value,expiry:options.expiration?options.expiration*1000:options.expirationTtl?Date.now()+options.expirationTtl*1000:undefined});}
 async delete(k){this.rows.delete(k);}
 async list({prefix='' }={}){return {keys:[...this.rows.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true};}
}
// D1 stand-in over node:sqlite with the real migrations. batch() is one transaction, like D1.
function d1(sqlite,hook){
 const exec=(q,p,mode)=>{hook(q);const st=sqlite.prepare(q);if(mode==='run'&&!/\bRETURNING\b/i.test(q)&&!/^\s*SELECT/i.test(q)){const r=st.run(...p);return {results:[],meta:{changes:Number(r.changes)}};}const rows=st.all(...p);return {results:rows,meta:{changes:rows.length}};};
 const stmt=(q,p=[])=>({bind:(...b)=>stmt(q,b),q,p,
  async first(col){const r=exec(q,p,'all').results[0]??null;return col&&r?r[col]:r;},
  async run(){return exec(q,p,'run');},async all(){return exec(q,p,'all');}});
 return {prepare:q=>stmt(q),async batch(list){sqlite.exec('BEGIN');try{const out=list.map(s=>exec(s.q,s.p,'run'));sqlite.exec('COMMIT');return out;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};
}
async function fixture({publisher=false}={}){
 const origin='https://library-'+crypto.randomUUID()+'.example.test',resource=origin+'/mcp',redirect='http://127.0.0.1/callback';
 const sqlite=new DatabaseSync(':memory:');
 for(const f of readdirSync(new URL('../migrations/',import.meta.url)).sort())sqlite.exec(readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'));
 const now=new Date().toISOString();
 sqlite.exec(`INSERT INTO principals VALUES ('human','human','i','s1','Owner','${now}'), ('agt_pub','agent','i','s2','Publisher','${now}');
  INSERT INTO projects VALUES ('project','human','Synthetic','${now}');
  INSERT INTO oauth_connections (id, owner_principal_id, project_id, client_id, client_name, redirect_uri, resource, can_read, can_write, created_at, expires_at) VALUES ('oac_synthetic12345','human','project','c','C','r','res',1,0,'${now}',${Date.now()+30*86400000});
  INSERT INTO oauth_connection_projects VALUES ('oac_synthetic12345','project',0);
  INSERT INTO review_grants (path_kind, path_id, project_id, created_at) VALUES ('oauth','oac_synthetic12345','project','${now}');
  INSERT INTO app_clients (id, owner_principal_id, client_id, display_name, redirect_uris, origins, created_at) VALUES ('apc_synthetic','human','placeholder','Synthetic app','[]','[]','${now}');
  INSERT INTO publishers (id, owner_principal_id, principal_id, app_client_id, display_name, project_id, created_at) VALUES ('pub_synthetic12345','human','agt_pub','apc_synthetic','Synthetic','project','${now}');`);
 let fail,revokedDuringRenewal=false;
 const hook=q=>{
  const stage=/^UPDATE oauth_connections SET expires_at/.test(q)?'renew':/FROM oauth_connections WHERE id|FROM publishers pb JOIN/.test(q)?'read':/FROM oauth_connection_projects cp JOIN projects/.test(q)?'projects':null;
  if(stage&&fail===stage)throw Error('synthetic database outage');
  if(stage==='renew'&&revokedDuringRenewal)sqlite.exec("UPDATE oauth_connections SET revoked_at = 1");
 };
 const row=q=>sqlite.prepare(q).get();
 const DB=d1(sqlite,hook);
 const env={DB,OAUTH_KV:new KV(),APP_CONNECT_ENABLED:publisher?'1':undefined},as=servers(origin,publisher).as,api=as.getOAuthApi(env);
 const client=await api.createClient({clientName:'Synthetic client',redirectUris:[redirect],tokenEndpointAuthMethod:'none'});
 sqlite.prepare("UPDATE app_clients SET client_id = ?").run(client.clientId);
 const verifier='v'.repeat(64),challenge=createHash('sha256').update(verifier).digest('base64url');
 const authorize=async epoch=>{
  const scope=publisher?['agentlib:publish','offline_access']:['agentlib:read','offline_access'],res=publisher?origin+'/v1':resource;
  const complete=await api.completeAuthorization({request:{clientId:client.clientId,redirectUri:redirect,responseType:'code',resource:res,scope,codeChallenge:challenge,codeChallengeMethod:'S256',state:'synthetic'},userId:publisher?`pub_synthetic12345.e${epoch}`:'oac_synthetic12345',metadata:{},scope,props:publisher?{publisher_id:'pub_synthetic12345',epoch}:{connection_id:'oac_synthetic12345'},revokeExistingGrants:false});
  const r=await send({grant_type:'authorization_code',code:new URL(complete.redirectTo).searchParams.get('code'),code_verifier:verifier,redirect_uri:redirect},res);
  assert.equal(r.status,200,JSON.stringify(r.body));return r;
 };
 const send=async(fields,res=publisher?origin+'/v1':resource)=>{const response=await handleOAuthHost(new Request(origin+'/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:client.clientId,resource:res,...fields})}),env,{},new URL(origin).host);return {status:response.status,body:await response.json(),retryAfter:response.headers.get('retry-after')};};
 const issued=await authorize(1);
 const connection={get revoked_at(){return row("SELECT revoked_at FROM oauth_connections").revoked_at;},set revoked_at(v){sqlite.prepare("UPDATE oauth_connections SET revoked_at = ?").run(v);sqlite.prepare("UPDATE publishers SET revoked_at = ?").run(v);},
  get expires_at(){return row("SELECT expires_at FROM oauth_connections").expires_at;},set expires_at(v){sqlite.prepare("UPDATE oauth_connections SET expires_at = ?").run(v);}};
 const audits=action=>sqlite.prepare("SELECT * FROM audits WHERE action = ? ORDER BY seq").all(action);
 const grants=()=>[...env.OAUTH_KV.rows.keys()].filter(k=>k.startsWith('grant:'));
 return {env,sqlite,connection,issued,as,client,send,audits,grants,authorize,row,
  publisherRow:()=>row("SELECT token_epoch, revoked_at FROM publishers"),
  expireClaims:()=>sqlite.exec("UPDATE oauth_code_redemptions SET redeemed_at = redeemed_at - 300001"),
  clearClaims:()=>sqlite.exec("DELETE FROM oauth_code_redemptions"),
  ageRotation:ms=>sqlite.prepare("UPDATE oauth_refresh_rotations SET rotated_at = rotated_at - ?").run(ms),
  setFailure:v=>{fail=v;},raceRevocation:()=>{revokedDuringRenewal=true;},refresh:token=>send({grant_type:'refresh_token',refresh_token:token??issued.body.refresh_token})};
}
for(const stage of ['read','projects','renew'])test('temporary '+stage+' failure preserves the grant and original refresh token',async()=>{
 const f=await fixture();f.setFailure(stage);
 const failed=await f.refresh();assert.equal(failed.status,503);assert.equal(failed.body.error,'temporarily_unavailable');assert.equal(failed.retryAfter,'300');
 f.setFailure(undefined);assert.equal((await f.refresh()).status,503,'in-flight claim cools down without burning the token');f.expireClaims();const retry=await f.refresh();assert.equal(retry.status,200,JSON.stringify(retry.body));assert.equal(retry.body.expires_in,900);assert.notEqual(retry.body.refresh_token,f.issued.body.refresh_token);
 assert.equal(f.connection.expires_at,Date.UTC(9999,0,1));
});
for(const state of ['revoked','expired','revoked-during-renewal'])test(state+' connections cannot renew',async()=>{
 const f=await fixture();if(state==='revoked')f.connection.revoked_at=1;else if(state==='expired')f.connection.expires_at=1;else f.raceRevocation();
 const r=await f.refresh();assert.equal(r.status,400);assert.equal(r.body.error,'invalid_grant');
 assert.equal((await f.refresh()).body.error,'invalid_grant','revoked grant remains unusable');
});
test('active legacy connections migrate on renewal; OAuth grants and clients survive the former 30-day deadline',async()=>{
 const f=await fixture(),now=Date.now,at=now();
 let r=await f.refresh();assert.equal(r.status,200);
 try{
  Date.now=()=>at+45*86400000;
  r=await f.refresh(r.body.refresh_token);assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.expires_in,900);
  const grantKey=[...f.env.OAUTH_KV.rows.keys()].find(k=>k.startsWith('grant:'));
  const grant=await f.env.OAUTH_KV.get(grantKey,'json');assert.ok(grant.expiresAt*1000>Date.now()+9*365*86400000);
 }finally{Date.now=now;}
});

test('publisher refresh survives a database outage but confirmed revocation still ends its grant',async()=>{
 const f=await fixture({publisher:true});f.setFailure('read');
 const outage=await f.refresh();assert.equal(outage.status,503);assert.equal(outage.body.error,'temporarily_unavailable');
 f.setFailure(undefined);assert.equal((await f.refresh()).status,503,'in-flight claim cools down without burning the token');f.expireClaims();const retry=await f.refresh();assert.equal(retry.status,200);
 f.connection.revoked_at=1;const revoked=await f.refresh(retry.body.refresh_token);assert.equal(revoked.status,400);assert.equal(revoked.body.error,'invalid_grant');
});

test('cleanup of 31-day redemption history never permits replay of a previous refresh token',async()=>{
 const f=await fixture(),old=f.issued.body.refresh_token;const renewed=await f.refresh();assert.equal(renewed.status,200);
 const now=Date.now,at=now();try{
  Date.now=()=>at+45*86400000;f.clearClaims();
  const replay=await f.refresh(old);assert.equal(replay.status,400);assert.equal(replay.body.error,'invalid_grant');
  assert.equal((await f.refresh(renewed.body.refresh_token)).status,200,'the current token still renews');
 }finally{Date.now=now;}
});

test('confirmed revocation takes priority over a pending refresh claim',async()=>{
 const f=await fixture({publisher:true});f.setFailure('read');assert.equal((await f.refresh()).status,503);
 f.setFailure(undefined);f.connection.revoked_at=1;
 const revoked=await f.refresh();assert.equal(revoked.status,400);assert.equal(revoked.body.error,'invalid_grant');
});

// Refresh grace (docs/agent-setup.md#refresh-tokens): the previous refresh token is accepted once, within 10 minutes of
// its rotation, while its successor is unused (a lost response). After the successor was used it is a replay: revoke.
const KINDS=[['connection',{}],['publisher',{publisher:true}]];
const tokenFree=(f,tokens)=>{const all=JSON.stringify(f.sqlite.prepare("SELECT * FROM audits").all())+JSON.stringify(f.sqlite.prepare("SELECT * FROM oauth_refresh_rotations").all());for(const t of tokens)assert.ok(!all.includes(t)&&!all.includes(t.split(':')[2]),'no token values stored in D1');};
const objectId=publisher=>publisher?'pub_synthetic12345':'oac_synthetic12345';
for(const [kind,opts] of KINDS){
 test(kind+': lost response - the previous token is accepted within the window, its successor is burned, the new pair works',async()=>{
  const f=await fixture(opts),P=f.issued.body.refresh_token;
  const lost=await f.refresh(P);assert.equal(lost.status,200);const N=lost.body.refresh_token;
  const grace=await f.refresh(P);assert.equal(grace.status,200,JSON.stringify(grace.body));const G=grace.body.refresh_token;
  assert.notEqual(G,N);assert.notEqual(grace.body.access_token,lost.body.access_token);
  const successor=await f.refresh(N);assert.equal(successor.status,400);assert.equal(successor.body.error,'invalid_grant');
  assert.equal((await f.refresh(P)).status,400,'the grace renewal happens once');
  const next=await f.refresh(G);assert.equal(next.status,200,'the new pair renews');
  const rows=f.audits('oauth.refresh_grace');assert.equal(rows.length,1);
  assert.equal(rows[0].object_id,objectId(opts.publisher));assert.equal(rows[0].actor_id,'human');assert.equal(rows[0].project_id,'project');assert.match(rows[0].result,/^ok client=/);
  assert.equal(f.audits('oauth.refresh_replay_revoked').length,0);
  assert.equal(f.connection.revoked_at,null);if(opts.publisher)assert.deepEqual({...f.publisherRow()},{token_epoch:1,revoked_at:null});
  tokenFree(f,[P,N,G,next.body.refresh_token]);
 });
 test(kind+': replay after the successor was used - invalid_grant, every token dead, revocation audited',async()=>{
  const f=await fixture(opts),P=f.issued.body.refresh_token;
  const r1=await f.refresh(P),r2=await f.refresh(r1.body.refresh_token);assert.equal(r2.status,200);
  const replay=await f.refresh(P);assert.equal(replay.status,400);assert.equal(replay.body.error,'invalid_grant');
  for(const t of [P,r1.body.refresh_token,r2.body.refresh_token])assert.equal((await f.refresh(t)).body.error,'invalid_grant');
  assert.deepEqual(f.grants(),[],'KV grant and its tokens deleted');
  assert.equal([...f.env.OAUTH_KV.rows.keys()].filter(k=>k.startsWith('token:')).length,0,'access tokens deleted');
  const rows=f.audits('oauth.refresh_replay_revoked');assert.equal(rows.length,1,'one audit row even after repeated replays');
  assert.equal(rows[0].object_id,objectId(opts.publisher));assert.match(rows[0].result,/^successor_used client=/);
  if(opts.publisher){assert.deepEqual({...f.publisherRow()},{token_epoch:2,revoked_at:null},'Option A: epoch bumped, publisher stays resumable');}
  else{assert.ok(f.connection.revoked_at>0,'connection disconnected');assert.equal(f.row("SELECT COUNT(*) AS n FROM review_grants").n,0,'review permission removed');}
  tokenFree(f,[P,r1.body.refresh_token,r2.body.refresh_token]);
 });
 test(kind+': previous token while its successor\'s renewal is in flight - revoked (in_flight)',async()=>{
  const f=await fixture(opts),P=f.issued.body.refresh_token;
  const r1=await f.refresh(P);f.setFailure('read');assert.equal((await f.refresh(r1.body.refresh_token)).status,503,'successor claimed, renewal unfinished');f.setFailure(undefined);
  const replay=await f.refresh(P);assert.equal(replay.status,400);assert.equal(replay.body.error,'invalid_grant');
  assert.match(f.audits('oauth.refresh_replay_revoked')[0]?.result??'',/^in_flight client=/);assert.deepEqual(f.grants(),[]);
 });
 test(kind+': outside the 10-minute window - refused without revocation',async()=>{
  const f=await fixture(opts),P=f.issued.body.refresh_token;
  const r1=await f.refresh(P);f.ageRotation(600001);
  const late=await f.refresh(P);assert.equal(late.status,400);assert.equal(late.body.error,'invalid_grant');
  assert.equal(f.audits('oauth.refresh_replay_revoked').length,0);assert.equal(f.audits('oauth.refresh_grace').length,0);
  assert.equal(f.connection.revoked_at,null);if(opts.publisher)assert.equal(f.publisherRow().token_epoch,1);
  assert.equal((await f.refresh(r1.body.refresh_token)).status,200,'the successor still renews');
 });
 test(kind+': two concurrent replays of the previous token - exactly one winner',async()=>{
  const f=await fixture(opts),P=f.issued.body.refresh_token;
  const r1=await f.refresh(P);
  const rs=await Promise.all(Array.from({length:4},()=>f.refresh(P)));
  assert.equal(rs.filter(r=>r.status===200).length,1,rs.map(r=>r.status).join(','));
  assert.ok(rs.filter(r=>r.status!==200).every(r=>r.body.error==='invalid_grant'));
  assert.equal(f.audits('oauth.refresh_grace').length,1);assert.equal(f.audits('oauth.refresh_replay_revoked').length,0);
  assert.equal((await f.refresh(r1.body.refresh_token)).status,400,'burned successor');
  assert.equal((await f.refresh(rs.find(r=>r.status===200).body.refresh_token)).status,200,'the winner renews');
 });
 test(kind+': tokens two or more generations old are refused, as before, without revocation',async()=>{
  const f=await fixture(opts),P=f.issued.body.refresh_token;
  let t=P;for(let i=0;i<3;i++){const r=await f.refresh(t);assert.equal(r.status,200);t=r.body.refresh_token;}
  const old=await f.refresh(P);assert.equal(old.status,400);assert.equal(old.body.error,'invalid_grant');
  assert.equal(f.audits('oauth.refresh_replay_revoked').length,0);assert.equal(f.connection.revoked_at,null);
  assert.equal((await f.refresh(t)).status,200,'the current token still renews');
 });
}
test('a grace renewal the provider refuses releases the claim; the successor is not burned',async()=>{
 const f=await fixture(),P=f.issued.body.refresh_token;
 const r1=await f.refresh(P);f.setFailure('read');
 assert.equal((await f.refresh(P)).status,503);f.setFailure(undefined);
 assert.equal(f.row("SELECT grace_claimed_at FROM oauth_refresh_rotations").grace_claimed_at,null);
 assert.equal((await f.refresh(r1.body.refresh_token)).status,200,'the successor still renews');
 assert.equal(f.audits('oauth.refresh_grace').length,0);
});
test('replay after a grace renewal was used revokes the grant',async()=>{
 const f=await fixture(),P=f.issued.body.refresh_token;
 await f.refresh(P);const g=await f.refresh(P);assert.equal(g.status,200);
 assert.equal((await f.refresh(g.body.refresh_token)).status,200);
 const replay=await f.refresh(P);assert.equal(replay.body.error,'invalid_grant');assert.ok(f.connection.revoked_at>0);
 assert.match(f.audits('oauth.refresh_replay_revoked')[0].result,/^successor_used/);
});
test('authorization codes are still single use',async()=>{
 const f=await fixture();assert.equal(f.audits('oauth.refresh_grace').length,0);
 assert.equal(f.row("SELECT COUNT(*) AS n FROM oauth_refresh_rotations").n,0,'code exchange records no rotation');
});
