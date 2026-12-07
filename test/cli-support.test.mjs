// TDD: real local Worker, D1/R2 and synthetic people. Never production credentials.
import {existsSync,mkdirSync} from 'node:fs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startServer, key } from './helpers.mjs';
import { SERVER_PORTS } from './ports.mjs';
const port=SERVER_PORTS['cli-support'], API=`http://127.0.0.1:${port}`, APP=`http://localhost:${port}`;
const P='synthetic-cli'; let s,o;
const sha=v=>createHash('sha256').update(v).digest('hex');
async function call(path,body,token,method='POST') { const r=await fetch(API+path,{method,headers:{...(body!==undefined?{'content-type':'application/json'}:{}),...(token?{authorization:`Bearer ${token}`}:{})},body:body===undefined?undefined:JSON.stringify(body)}); return {status:r.status,body:await r.json()}; }
async function begin(email='owner@example.test') {const secret='alk_'+Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');const r=await call('/v1/auth/device',{token_hash:sha(secret),email});assert.equal(r.status,201,JSON.stringify(r));return {...r.body,secret};}
const poll=d=>call('/v1/auth/device/poll',{device_code:d.device_code});
before(async()=>{mkdirSync('tmp/cli-evidence',{recursive:true});s=await startServer('cli-support',port,{vars:{APP_HOST:`localhost:${port}`,MCP_HOST:`127.0.0.1:${port}`,APP_CONNECT_ENABLED:'1',RATE_READS_PER_MIN:'100000',RATE_WRITES_PER_MIN:'100000',RATE_CLI_STARTS_PER_MIN:'1000'},readyBase:APP});o=await s.loginAt(APP);assert.equal((await o.req('POST','/api/projects',{id:P,title:'CLI synthetic'})).status,201);});
after(async()=>{await s?.stop()});
test('device login: no secret on server; explicit code confirmation and scopes, repeatable polling, usable key',async()=>{
 const d=await begin(); assert.match(d.user_code,/^[A-Z2-9]{4}-[A-Z2-9]{4}$/); assert.equal(d.verification_uri,APP+'/#/cli'); assert.ok(d.verification_uri_complete.endsWith('/'+d.user_code)); assert.equal(d.expires_in,600);
 assert.equal((await poll(d)).body.error.code,'authorization_pending'); assert.equal((await poll(d)).body.error.code,'slow_down');
 assert.equal((await o.req('POST','/api/cli/device/'+d.user_code+'/approve',{confirm_code:false,projects:[{project_id:P,access:'read_write'}]})).status,400);
 const a=await o.req('POST','/api/cli/device/'+d.user_code+'/approve',{confirm_code:true,lifetime_days:30,projects:[{project_id:P,access:'read_write'}]}); assert.equal(a.status,201,JSON.stringify(a)); assert.ok(!JSON.stringify(a.body).includes(d.secret));
 const approved=await poll(d);assert.equal(approved.status,200);assert.equal(approved.body.status,'approved');assert.equal(approved.body.account.email,'owner@example.test');assert.ok(!JSON.stringify(approved).includes(d.secret));
 assert.deepEqual((await poll(d)).body,approved.body);
 assert.equal((await call('/v1/connection-info',undefined,d.secret,'GET')).status,200);
 assert.equal((await o.req('POST','/api/cli/device/'+d.user_code+'/approve',{confirm_code:true,projects:[{project_id:P,access:'read'}]})).status,409);
});
test('device login: wrong account, denied, unknown, malformed, CSRF and project scope fail closed',async()=>{
 const wrong=await begin('someone@example.test');assert.equal((await o.req('POST','/api/cli/device/'+wrong.user_code+'/approve',{confirm_code:true,projects:[{project_id:P,access:'read'}]})).status,409);
 const d=await begin();assert.equal((await o.req('POST','/api/cli/device/'+d.user_code+'/approve',{confirm_code:true,projects:[{project_id:P,access:'read'}]},{noCsrf:true})).status,403);
 assert.equal((await o.req('POST','/api/cli/device/'+d.user_code+'/approve',{confirm_code:true,projects:[{project_id:'missing',access:'read'}]})).status,404);
 assert.equal((await o.req('POST','/api/cli/device/'+d.user_code+'/deny',{})).status,200);assert.equal((await poll(d)).body.error.code,'access_denied');
 assert.equal((await call('/v1/auth/device',{token_hash:'no'})).status,400);assert.equal((await call('/v1/auth/device/poll',{device_code:'not-a-code'})).status,400);
 assert.equal((await call('/v1/auth/device/poll',{device_code:'dvc_'+ 'a'.repeat(43)})).body.error.code,'expired_token');
});
test('CLI REST: binary round trip and guarded metadata/trash share authorization and immutable history',async()=>{
 const k=(await o.req('POST','/api/api-keys',{label:'CLI fixture',lifetime_days:1,projects:[{project_id:P,access:'read_write'}]})).body.secret;
 async function mutation(method,path,body,idem=key()){const r=await fetch(API+path,{method,headers:{authorization:`Bearer ${k}`,'content-type':'application/json','idempotency-key':idem},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};}
 const bytes=Buffer.from('arbitrary synthetic bytes\0\xff','latin1');
 const b=await mutation('POST',`/v1/projects/${P}/uploads`,{title:'test.bin',mime:'application/octet-stream',size:bytes.length,sha256:sha(bytes),change_note:'CLI fixture'});assert.equal(b.status,201,JSON.stringify(b));
 assert.equal((await fetch(API+b.body.put_url,{method:'PUT',headers:{authorization:`Bearer ${k}`},body:bytes})).status,200);
 const f=await mutation('POST',`/v1/projects/${P}/uploads/${b.body.upload_id}/finish`,{});assert.equal(f.status,200,JSON.stringify(f));const id=f.body.artifact_id;
 const raw=await fetch(`${API}/v1/projects/${P}/files/${id}/content?revision=1`,{headers:{authorization:`Bearer ${k}`}});assert.deepEqual(Buffer.from(await raw.arrayBuffer()),bytes);
 const m=await mutation('PATCH',`/v1/projects/${P}/files/${id}`,{expected_meta_version:1,title:'renamed.bin',folder:'CLI/Nested',change_note:'Rename fixture'});assert.equal(m.status,200,JSON.stringify(m));assert.equal(m.body.meta_version,2);
 assert.equal((await mutation('PATCH',`/v1/projects/${P}/files/${id}`,{expected_meta_version:1,title:'stale'})).status,409);
 assert.equal((await mutation('PATCH',`/v1/projects/${P}/files/${id}`,{expected_meta_version:2,trashed:true})).status,200);
 assert.equal((await mutation('PATCH',`/v1/projects/${P}/files/${id}`,{expected_meta_version:3,trashed:false})).status,404);
 assert.equal((await mutation('PATCH',`/v1/projects/${P}/files/${id}`,{expected_meta_version:3,title:'hidden change'})).status,404);
 assert.equal((await call('/v1/me',undefined,k,'GET')).status,403);
});
test('device approval: expiry, concurrent approval, hash-only storage, revoked key and browser UX',async()=>{
 const d=await begin();const body={confirm_code:true,lifetime_days:7,projects:[{project_id:P,access:'read'}]};
 const outcomes=await Promise.all([o.req('POST','/api/cli/device/'+d.user_code+'/approve',body),o.req('POST','/api/cli/device/'+d.user_code+'/approve',body)]);assert.deepEqual(outcomes.map(x=>x.status).sort(),[201,409]);
 const info=await call('/v1/connection-info',undefined,d.secret,'GET');assert.equal(info.body.account,undefined);assert.equal((await call('/v1/me',undefined,d.secret,'GET')).body.account.email,'owner@example.test');const keyId=info.body.connection.id;
 await o.req('POST','/api/api-keys/'+keyId+'/revoke',{});assert.equal((await poll(d)).body.error.code,'access_denied');
 const {execFileSync}=await import('node:child_process');const sql=q=>JSON.parse(execFileSync('wrangler',['d1','--config','wrangler.local.toml','execute','DB','--local','--persist-to',s.dir,'--json','--command',q],{env:{...process.env,CI:'1',NO_COLOR:'1'}}))[0].results;
 const expiry=await begin();sql(`UPDATE cli_device_requests SET expires_at=0 WHERE user_hash='${sha(expiry.user_code)}'`);assert.equal((await poll(expiry)).body.error.code,'expired_token');assert.equal((await o.req('POST','/api/cli/device/'+expiry.user_code+'/approve',body)).status,410);
 const rows=sql('SELECT * FROM cli_device_requests');assert.ok(!JSON.stringify(rows).includes(d.secret));assert.ok(!JSON.stringify(rows).includes(d.device_code));assert.ok(!JSON.stringify(rows).includes(d.user_code));
});
const CHROME=process.env.CHROME_PATH ?? (process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome');
const PUPPETEER=process.env.HOME+'/.npm-packages/lib/node_modules/puppeteer';
test('browser shows matching code and requires scope approval',{skip:!existsSync(CHROME)||!existsSync(PUPPETEER)?'Chrome/Puppeteer unavailable':false},async()=>{
 const {createRequire}=await import('node:module');const browser=await createRequire(import.meta.url)(PUPPETEER).launch({executablePath:CHROME,headless:true});
 try{const pg=await browser.newPage();const ui=await begin();await pg.goto(APP+'/#/cli/'+ui.user_code);await pg.waitForSelector('input[name="passphrase"]');await pg.type('input[name="passphrase"]',s.passphrase());await Promise.all([pg.waitForFunction(()=>document.querySelector('button.cx-yes')),pg.click('button[type="submit"]')]);assert.ok((await pg.evaluate(()=>document.body.innerText)).includes(ui.user_code));assert.equal(await pg.$eval('.cx-step2',x=>x.hidden),true,'nothing to approve until the code is recognized');assert.ok(await pg.$eval('[aria-label="Connection lifetime"]',x=>Array.from(x.options).some(o=>o.value==='1')));await pg.click('button.cx-yes');await pg.waitForFunction(()=>!document.querySelector('.cx-step2').hidden);await pg.select('select[data-pid="'+P+'"]','read');await pg.click('form button[type="submit"]');await pg.waitForFunction(()=>document.body.textContent.includes('CLI connected') || document.querySelector('form .msg')?.textContent);assert.ok((await pg.evaluate(()=>document.body.textContent)).includes('CLI connected'),await pg.evaluate(()=>document.body.innerText));assert.equal((await poll(ui)).body.status,'approved');await pg.screenshot({path:'tmp/cli-evidence/device-browser.png'});}finally{await browser.close()}
});

test('starting a request and polling have independent IP budgets',async()=>{const d=await begin();await poll(d);const {execFileSync}=await import('node:child_process');const rows=JSON.parse(execFileSync('wrangler',['d1','--config','wrangler.local.toml','execute','DB','--local','--persist-to',s.dir,'--json','--command',"SELECT DISTINCT k FROM rate_counters WHERE k LIKE 'cli-device:%'"] ,{env:{...process.env,CI:'1',NO_COLOR:'1'}}))[0].results;assert.equal(rows.length,2,'start and poll counters must be separate');});
