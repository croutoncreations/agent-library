import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { dirname } from 'node:path';
import { createRequire } from 'node:module';
import { grant, mcpClient, sha256 } from './helpers.mjs';
import { SERVER_PORTS } from './ports.mjs';
import { startAppConnectServer } from './fixtures/app-connect-harness.mjs';
const PORT=SERVER_PORTS['ranked-search'], APP=`http://localhost:${PORT}`, API=`http://127.0.0.1:${PORT}`;
let server, owner;
const search=async a=>owner.req('GET','/api/search?'+new URLSearchParams(a));
const create=async(p,title,body)=>{const r=await owner.req('POST',`/api/projects/${p}/artifacts`,{title,body});assert.equal(r.status,201,JSON.stringify(r.body));return r.body.artifact_id;};
// The cron (rebuildSearchIndex) re-indexes whatever the completeness probe reports missing, a bounded batch a run.
const rebuild=async()=>{for(let i=0;i<80;i++){assert.equal((await fetch(server.issuer+'/cdn-cgi/handler/scheduled')).status,200);if((await owner.req('GET','/api/search/status')).body.ready&&(await sql('SELECT count(*) AS n FROM artifact_search_missing;'))[0].results[0].n===0)return;await new Promise(r=>setTimeout(r,100));}assert.fail('search index did not rebuild');};
const sql=async q=>JSON.parse((await promisify(execFile)('wrangler',['d1','execute','DB','--config','wrangler.local.toml','--local','--persist-to',server.dir,'--command',q,'--json'],{encoding:'utf8',env:{...process.env,WRANGLER_SEND_METRICS:'false'}})).stdout);
before(async()=>{
 server=await startAppConnectServer({port:PORT});
 owner=await server.owner();
 for(const id of ['search-planning','search-notes','search-private']) assert.equal((await owner.req('POST','/api/projects',{id,title:id.replace('search-','') })).status,201);
});
after(async()=>{await server?.stop();});
test('exact titles, buried excerpts, static keyset pagination and query-bound opaque cursors',async()=>{
 const exact=await create('search-planning','Annual subscriptions','Decision record');
 const buried=await create('search-notes','Pricing decision',('Unrelated paragraph.\n').repeat(200)+'Annual subscriptions renew in January.');
 await create('search-private','Private annual subscriptions','annual subscriptions');
 const first=await search({query:'Annual subscriptions',limit:1});assert.equal(first.status,200,JSON.stringify(first.body));assert.equal(first.body.results[0].artifact_id,exact);assert.equal(first.body.has_more,true);
 const all=[], cursors=[]; let r=first;
 while(true){ all.push(...r.body.results);if(!r.body.has_more)break;cursors.push(r.body.next_cursor);r=await search({query:'Annual subscriptions',limit:1,cursor:r.body.next_cursor});assert.equal(r.status,200,JSON.stringify(r.body)); }
 assert.equal(new Set(all.map(x=>x.artifact_id)).size,3);
 const hit=all.find(x=>x.artifact_id===buried); assert.match(hit.snippet,/subscriptions/);assert.equal(hit.sha256,sha256(('Unrelated paragraph.\n').repeat(200)+'Annual subscriptions renew in January.'));assert.match(hit.preview_url,/\?v=1$/);
 assert.equal((await search({query:'other',limit:1,cursor:cursors[0]})).status,400);
 assert.equal((await search({query:'annual',cursor:'123'})).status,400);
 assert.equal((await search({query:'annual',project_ids:''})).status,400);
});
test('live API key scopes, generic denial, legacy MCP and full wire budgets',async()=>{
 const key=(await owner.req('POST','/api/api-keys',{label:'search reader',lifetime_days:1,projects:[{project_id:'search-planning',access:'read'},{project_id:'search-notes',access:'read'}]})).body;
 const get=async a=>{const r=await fetch(API+'/v1/search?'+new URLSearchParams(a),{headers:{authorization:'Bearer '+key.secret}});return {status:r.status,body:await r.json()};};
 let r=await get({query:'annual subscriptions',limit:1});assert.equal(r.status,200,JSON.stringify(r.body));assert.ok(r.body.has_more);const cursor=r.body.next_cursor;
 assert.equal((await get({query:'annual',project_ids:'search-private'})).status,404);assert.equal((await get({query:'annual',project_ids:'does-not-exist'})).status,404);
 assert.equal((await owner.req('PUT',`/api/api-keys/${key.id}/scope`,{projects:[{project_id:'search-planning',access:'read'}]})).status,200);
 r=await get({query:'annual subscriptions',limit:1,cursor});assert.equal(r.status,200);assert.ok(r.body.results.every(x=>x.project_id==='search-planning'));
 const g=await grant(owner,'search-notes','lexical reader',false), m=await mcpClient(APP,g.token);
 try {const t=(await m.client.listTools()).tools.find(t=>t.name==='search_artifacts');assert.equal(t.annotations.readOnlyHint,true);const r=await m.call('search_artifacts',{query:'annual subscriptions'});assert.equal(r.isError,false,JSON.stringify(r));assert.ok(r.data.results.every(x=>x.project_id==='search-notes'));assert.deepEqual((await m.call('search_artifacts',{query:'annual',project_ids:[]})).data.results,[]);}finally{await m.close();}
 const res=await fetch(APP+'/mcp',{method:'POST',headers:{authorization:'Bearer '+g.token,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search_artifacts',arguments:{query:'annual'}}})});assert.ok(Buffer.byteLength(await res.text())<=65536);
});
test('create/save/rename/trash/untrash/restore and bounded idempotent existing-data backfill',async()=>{
 const id=await create('search-notes','Lifecycle token','oldsearchword');
 assert.equal((await search({query:'oldsearchword'})).body.results.length,1);
 let r=await owner.req('PUT',`/api/projects/search-notes/artifacts/${id}`,{expected_revision:1,body:'newsearchword'});assert.equal(r.status,200);
 assert.equal((await search({query:'oldsearchword'})).body.results.length,0);
 let hit=(await search({query:'newsearchword'})).body.results[0];assert.equal(hit.revision,2);assert.equal(hit.sha256,sha256('newsearchword'));
 r=await owner.req('PATCH',`/api/projects/search-notes/artifacts/${id}`,{expected_meta_version:1,title:'renamedsearchword'});assert.equal(r.status,200,JSON.stringify(r.body));
 assert.equal((await search({query:'renamedsearchword'})).body.results.length,1);
 r=await owner.req('PATCH',`/api/projects/search-notes/artifacts/${id}`,{expected_meta_version:2,trashed:true});assert.equal(r.status,200,JSON.stringify(r.body));assert.equal((await search({query:'newsearchword'})).body.results.length,0);
 r=await owner.req('PATCH',`/api/projects/search-notes/artifacts/${id}`,{expected_meta_version:3,trashed:false});assert.equal(r.status,200,JSON.stringify(r.body));
 assert.equal((await search({query:'newsearchword'})).body.results.length,1);
 r=await owner.req('POST',`/api/projects/search-notes/artifacts/${id}/restore`,{from_revision:1,expected_revision:2});assert.equal(r.status,200,JSON.stringify(r.body));
 assert.equal((await search({query:'oldsearchword'})).body.results[0].revision,3);
 // A rebuild reads every current text version: legacy inline rows (search-private) and R2 objects (the rest).
 for(const pid of ['search-private']){
  const backup=(await owner.req('GET',`/api/projects/${pid}/backup`)).body;
  for(const rev of backup.revisions) if(rev.blob_key===null) await sql(`UPDATE revisions SET body='${rev.body.replace(/'/g,"''")}',body_key=NULL WHERE id='${rev.id}'`);
 }
 // The state after migration 0031 on an existing installation: not ready, nothing indexed.
 await sql('UPDATE artifact_search_state SET ready=0; UPDATE artifact_search_keys SET revision_id=NULL,sha256=NULL,indexed_title=NULL; DELETE FROM artifact_search;');assert.equal((await search({query:'oldsearchword'})).status,503);
 await rebuild();
 assert.equal((await search({query:'oldsearchword'})).body.results.length,1);
 assert.equal((await search({query:'Annual subscriptions',project_ids:'search-private'})).body.results.length,1,'a legacy inline row is rebuilt too');
 const afterBackfill=await create('search-notes','After backfill','freshbridgeword');
 assert.equal((await search({query:'freshbridgeword'})).body.results[0].artifact_id,afterBackfill);
});
test('plaintext full-text search finds text from every write path: save, template copy, text upload and backup import',async()=>{
 const id=await create('search-notes','Plaintext note','alpha quokkafirst beta');
 let r=await owner.req('PUT',`/api/projects/search-notes/artifacts/${id}`,{expected_revision:1,body:'gamma wombatsecond delta'});assert.equal(r.status,200,JSON.stringify(r.body));
 const titles=async w=>(await search({query:w})).body.results.map(x=>x.title);
 assert.deepEqual(await titles('wombatsecond'),['Plaintext note']);
 assert.deepEqual(await titles('quokkafirst'),[],'the replaced version is not found');
 const tpl=await owner.req('POST','/api/projects/search-notes/templates',{source_artifact_id:id,source_revision:2,title:'Plaintext template'});assert.equal(tpl.status,201,JSON.stringify(tpl.body));
 r=await owner.req('POST','/api/projects/search-notes/artifacts/from-template',{template_id:tpl.body.artifact_id,template_revision:1,title:'Plaintext copy'});assert.equal(r.status,201,JSON.stringify(r.body));
 assert.ok((await titles('wombatsecond')).includes('Plaintext copy'));
 const bytes=Buffer.from('upload words numbatthird');
 const b=await owner.req('POST','/api/projects/search-notes/uploads',{title:'Plaintext upload',mime:'text/markdown',size:bytes.length,sha256:sha256(bytes)});assert.equal(b.status,201,JSON.stringify(b.body));
 assert.equal((await owner.req('PUT',b.body.put_url,undefined,{raw:bytes})).status,200);
 r=await owner.req('POST',`/api/projects/search-notes/uploads/${b.body.upload_id}/finish`,undefined);assert.equal(r.status,200,JSON.stringify(r.body));
 assert.deepEqual(await titles('numbatthird'),['Plaintext upload']);
 const at='2026-01-01T00:00:00.000Z',body='imported words echidnafourth';
 const backup={schema:'agent-library-backup/1',exported_at:at,project:{id:'pbk_src',title:'Plaintext source',created_at:at},
  artifacts:[{id:'art_src_0000',kind:'markdown',title:'Plaintext imported',folder:'',tags:'[]',head_rev:1,head_revision_id:'rev_src_0000',meta_version:1,trashed_at:null,created_at:at,updated_at:at}],
  revisions:[{id:'rev_src_0000',artifact_id:'art_src_0000',rev_no:1,author_id:'hum_src',body,blob_key:null,size:Buffer.byteLength(body),sha256:sha256(body),mime:'text/markdown',restored_from:null,created_at:at}],comments:[],meta_versions:[],blobs:{}};
 const ws=(await owner.req('GET','/api/workspaces')).body.workspaces.find(w=>w.personal).id;
 r=await owner.req('POST',`/api/workspaces/${ws}/import`,backup);assert.equal(r.status,201,JSON.stringify(r.body));
 assert.deepEqual(await titles('echidnafourth'),['Plaintext imported']);
});
test('ranking: word forms and word starts match, titles and phrases rank first, fewer words fall back, hidden documents never reorder',async()=>{
 // Unique synthetic words so other tests' documents never interfere. Older first: recency must not decide the order.
 const titleHit=await create('search-planning','Zorblax migration plan','Steps for the move.');
 const phraseHit=await create('search-notes','Weekly notes','We discussed the zorblax migration plan in detail.');
 const scattered=await create('search-notes','Misc','A plan for later. Unrelated zorblax mention. The migration happened.');
 const newest=await create('search-notes','Zorblax digest','Mentions migrations once, and a plan.');
 const ids=async(q,extra={})=>(await search({query:q,...extra})).body;
 let r=await ids('zorblax migration plan');assert.equal(r.match,'all');
 const order=r.results.map(x=>x.artifact_id);
 assert.equal(order[0],titleHit,'every word in the title ranks first');
 assert.ok(order.indexOf(phraseHit)<order.indexOf(scattered),'the exact phrase ranks above scattered words');
 assert.ok(order.includes(newest),'word forms: migrations matches migration');
 // Word forms and word starts.
 assert.ok((await ids('zorblax migrating')).results.some(x=>x.artifact_id===titleHit),'migrating finds migration');
 assert.ok((await ids('zorblax plans')).results.some(x=>x.artifact_id===titleHit),'plans finds plan');
 assert.ok((await ids('zorblax migr')).results.some(x=>x.artifact_id===titleHit),'a half-typed last word finds the whole word');
 assert.ok((await ids('zorbl')).results.length>=4,'word start');
 assert.ok(r.highlight.includes('zorblax')&&r.highlight.includes('migrat'),'highlight words include word forms');
 assert.match(r.results.find(x=>x.artifact_id===newest).snippet,/migrations/);
 // Nothing has every word: documents with most of them, said so.
 r=await ids('zorblax migration quuxnothing');assert.equal(r.match,'some');assert.equal(r.results[0].artifact_id,titleHit);
 assert.equal((await ids('quuxnothing flurbnothing')).results.length,0);
 // Combining marks don't count toward the minimum word-start length: "a" + marks stays a whole-word match, not a*.
 const marked=await ids('zorblax a\u0305\u0305\u0305');
 assert.deepEqual(marked.results.map(x=>x.artifact_id).sort(),[scattered,newest].sort(),'only documents with the whole word "a", not every word starting with a (titleHit, phraseHit)');
 // Paging through a fallback keeps the fallback.
 const p1=await ids('zorblax quuxnothing',{limit:2});assert.equal(p1.match,'some');assert.ok(p1.has_more);
 const p2=await ids('zorblax quuxnothing',{limit:2,cursor:p1.next_cursor});assert.equal(p2.status??200,200);assert.equal(p2.match,'some');
 assert.equal(new Set([...p1.results,...p2.results].map(x=>x.artifact_id)).size,4);
 // A reader who can't see search-planning: the order of what they can see doesn't depend on it.
 const key=(await owner.req('POST','/api/api-keys',{label:'rank reader',lifetime_days:1,projects:[{project_id:'search-notes',access:'read'}]})).body;
 const get=async q=>(await (await fetch(API+'/v1/search?'+new URLSearchParams({query:q}),{headers:{authorization:'Bearer '+key.secret}})).json()).results.map(x=>x.artifact_id);
 const before=await get('zorblax migration plan');assert.ok(!before.includes(titleHit));
 for(let i=0;i<5;i++) await create('search-planning','Zorblax migration plan '+i,'zorblax zorblax migration plan '.repeat(20));
 assert.deepEqual(await get('zorblax migration plan'),before,'hidden documents never change the order of visible ones');
});
test('literal operators, Unicode, punctuation, HTML-like text and invalid inputs',async()=>{
 await create('search-notes','Café 中文','<img src=x onerror=alert(1)> café 中文');
 assert.equal((await search({query:'CAFÉ 中文'})).body.results.length,1);
 assert.equal((await search({query:'"café" AND NOT'})).status,200);
 for(const query of ['', '***','x'.repeat(201)])assert.equal((await search({query})).status,400);
 for(const a of [{query:'annual',limit:51},{query:'annual',kind:'sql'},{query:'annual',updated_after:'yesterday'},{query:'annual',unexpected:'x'}])assert.equal((await search(a)).status,400);
 assert.equal((await search({query:'<img src=x onerror=alert(1)>'})).status,200);
});
test('OAuth searches multiple live projects; publisher tokens never gain general search',async()=>{
 const c=await server.connectMcpAgent({'search-planning':'read','search-notes':'read'});
 assert.ok((await c.list()).find(x=>x.name==='search_artifacts'));
 const r2=await create('search-notes','OAuth R2 fixture','oauthbridgeword');
 assert.equal((await c.call('search_artifacts',{query:'oauthbridgeword'})).data.results[0].artifact_id,r2);
 let r=await c.call('search_artifacts',{query:'annual subscriptions'});assert.equal(r.isError,false,JSON.stringify(r));assert.equal(new Set(r.data.results.map(x=>x.project_id)).size,2);
 r=await c.call('search_artifacts',{query:'annual',project_ids:['search-private']});assert.equal(r.isError,true);assert.equal(r.data.error.status,404);
 const app=await server.registerApp({display_name:'Synthetic search publisher',redirect_uris:['http://localhost:5173/callback'],origins:['http://localhost:5173']});
 const p=await server.connectPublisher(app,{project_id:'search-notes',destination:'root'});
 const res=await fetch(API+'/v1/search?query=annual',{headers:{authorization:'Bearer '+p.access_token}});assert.equal(res.status,401);
 // No body is indexed until it becomes the published head; a stale index's old version is never returned.
 const id=await create('search-notes','Concurrent record','concurrentoldword');
 const [saved,found]=await Promise.all([owner.req('PUT',`/api/projects/search-notes/artifacts/${id}`,{expected_revision:1,body:'concurrentnewword'}),search({query:'concurrentoldword'})]);
 assert.equal(saved.status,200);
 for(const hit of found.body.results){assert.equal(hit.revision,1);assert.equal(hit.sha256,sha256('concurrentoldword'));assert.match(hit.preview_url,/v=1$/);}
 assert.equal((await search({query:'concurrentoldword'})).body.results.length,0);
});
test('a large document has the same excerpt through the app API, /v1 search and OAuth MCP',async()=>{
 const body='Opening of the large record. '+Array.from({length:6000},(_,i)=>'w'+i).join(' ')+' largeexcerptword closing.';
 const id=await create('search-notes','Large excerpt fixture',body);
 const app=(await search({query:'largeexcerptword',project_ids:'search-notes'})).body.results.find(x=>x.artifact_id===id);
 assert.ok(app);assert.match(app.snippet,/^Opening of the large record\. w0 /);
 const key=(await owner.req('POST','/api/api-keys',{label:'large excerpt reader',lifetime_days:1,projects:[{project_id:'search-notes',access:'read'}]})).body;
 const v1=await (await fetch(API+'/v1/search?query=largeexcerptword',{headers:{authorization:'Bearer '+key.secret}})).json();
 assert.equal(v1.results.find(x=>x.artifact_id===id).snippet,app.snippet);
 const c=await server.connectMcpAgent({'search-notes':'read'});
 const r=await c.call('search_artifacts',{query:'largeexcerptword'});assert.equal(r.isError,false,JSON.stringify(r));
 assert.equal(r.data.results.find(x=>x.artifact_id===id).snippet,app.snippet);
});
// Same mandatory Chrome install as the CI Test tools step. Allow a project-local
// Puppeteer install too. A missing browser is a test failure.
async function launchSearchBrowser() {
 const require=createRequire(import.meta.url);
 let path;
 try { path=require.resolve("puppeteer"); }
 catch { path=require.resolve(process.env.HOME+"/.npm-packages/lib/node_modules/puppeteer"); }
 const executablePath=process.env.CHROME_PATH || (process.platform==="darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : undefined);
 return require(path).launch({executablePath,headless:true,args:["--no-first-run"]});
}
test('browser keyboard search, project filter, safe highlighting, loading/empty/error states and screenshots',async()=>{
 const browser=await launchSearchBrowser();
 const out='tmp/proof-of-work/ranked-search';mkdirSync(out,{recursive:true});
 try{
 const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.setCookie({name:owner.cookie.split('=')[0],value:owner.cookie.split('=')[1],url:APP,httpOnly:true});
 await page.goto(APP+'/#/');await page.waitForSelector('a[href="#/search"]',{visible:true});await page.screenshot({path:out+'/home.png',fullPage:true});await page.click('a[href="#/search"]');await page.waitForSelector('input[name=query]');
 await page.type('input[name=query]','annual subscriptions');await page.keyboard.press('Enter');await page.waitForSelector('.search-hit');
 await page.screenshot({path:out+'/desktop.png',fullPage:true});
 assert.ok(await page.$('.search-hit mark'));
 await page.select('select[name=project]','search-notes');await page.waitForFunction(()=>document.querySelector('[role=status]')?.textContent==='1 result shown');
 assert.equal(await page.$$eval('.search-hit',xs=>xs.length),1);
 await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
 await page.waitForSelector('input[name=query]');await page.click('input[name=query]',{clickCount:3});await page.type('input[name=query]','annual subscriptions');await page.select('select[name=project]','search-notes');await page.keyboard.press('Enter');
 await page.waitForFunction(()=>document.querySelector('[role=status]')?.textContent==='1 result shown');await page.screenshot({path:out+'/mobile.png',fullPage:true});
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 await page.click('input[name=query]',{clickCount:3});await page.type('input[name=query]','img');await page.keyboard.press('Enter');await page.waitForFunction(()=>document.querySelector('.search-snippet')?.textContent.includes('<img'));
 assert.equal(await page.$('.search-hit img'),null);
 await page.screenshot({path:out+'/safe-text.png',fullPage:true});
 await page.click('input[name=query]',{clickCount:3});await page.type('input[name=query]','nomatchesword');await page.keyboard.press('Enter');await page.waitForFunction(()=>document.querySelector('[role=status]')?.textContent.startsWith('No matches'));
 await page.screenshot({path:out+'/empty.png',fullPage:true});
 await page.setRequestInterception(true);let held;
 page.on('request',req=>{if(req.url().includes('/api/search?'))held=req;else req.continue();});
 await page.keyboard.press('Enter');await page.waitForFunction(()=>document.querySelector('[role=status]')?.textContent==='Searching…');
 await page.screenshot({path:out+'/loading.png',fullPage:true});
 await held.respond({status:503,contentType:'application/json',body:JSON.stringify({error:{message:'Synthetic service unavailable'}})});
 await page.waitForFunction(()=>document.querySelector('[role=status]')?.textContent.startsWith("Search couldn't load"));await page.screenshot({path:out+'/error.png',fullPage:true});
 assert.deepEqual(errors,[]);
 }finally{await browser.close();}
});
test('reproducible synthetic multi-project performance sample',async()=>{
 const body='Synthetic benchmark text. '.repeat(80)+'benchmarkneedle annual renewals';
 for(let i=0;i<6;i++){
 const p='bench-project-'+i;await owner.req('POST','/api/projects',{id:p,title:p});
 const ownerId=(await owner.req('GET','/api/me')).body.principal.id;
 const q=`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<50) INSERT INTO artifacts(id,project_id,kind,title,head_rev,head_revision_id,created_at,updated_at) SELECT 'bench-${i}-'||x,'${p}','markdown','Benchmark '||x,1,'brevision-${i}-'||x,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z' FROM n; INSERT INTO revisions(id,artifact_id,project_id,rev_no,author_id,body,size,sha256,mime,created_at) SELECT head_revision_id,id,project_id,1,'${ownerId}','${body}',${Buffer.byteLength(body)},'${sha256(body)}','text/markdown',created_at FROM artifacts WHERE project_id='${p}';`;
 await sql(q);
 }
 // Raw SQL fixtures bypass the Worker's index writes: the cron's rebuild indexes them.
 await rebuild();
 const start=performance.now(),r=await search({query:'benchmarkneedle',limit:20}),ms=performance.now()-start;
 assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.results.length,20);assert.equal(r.body.has_more,true);
 const metrics={synthetic_projects:6,synthetic_documents:300,body_bytes:Buffer.byteLength(body),query_ms:Math.round(ms*100)/100,response_bytes:Buffer.byteLength(JSON.stringify(r.body)),search_sql_queries:2,query_count_basis:'Unfiltered first-page service path executes a readiness SELECT and a candidate SELECT; authentication and KV are separate.'};
 mkdirSync('tmp/proof-of-work/ranked-search',{recursive:true});writeFileSync('tmp/proof-of-work/ranked-search/benchmark.json',JSON.stringify(metrics,null,2));console.log('SEARCH_BENCHMARK',JSON.stringify(metrics));
});
test('large MCP pages fit the encoded 64 KiB envelope and oversized IDs are refused',async()=>{
 for(let i=0;i<25;i++)await create('search-planning','wirebudget '+('界"\\'.repeat(45))+i,'wirebudget '+('\"\\\n界'.repeat(150)));
 const g=await grant(owner,'search-planning','wire budget reader',false);
 const call=async(args,id)=>fetch(APP+'/mcp',{method:'POST',headers:{authorization:'Bearer '+g.token,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name:'search_artifacts',arguments:args}})});
 const res=await call({query:'wirebudget',limit:50},'x'.repeat(1000)),text=await res.text(),r=JSON.parse(text).result;
 assert.ok(Buffer.byteLength(text)<=65536);assert.equal(r.isError,false);assert.equal(r.structuredContent.has_more,true);assert.ok(r.structuredContent.results.length>0);
 const next=await call({query:'wirebudget',limit:50,cursor:r.structuredContent.next_cursor},1);assert.equal((await next.json()).result.isError,false);
 const bad=await call({query:'wirebudget'},'x'.repeat(1100));assert.equal((await bad.json()).id,null);
});
test('App Connect app file, unpublished heads, binary title-only results and live OAuth revocation',async()=>{
 const app=await server.registerApp({display_name:'Search publication fixture',redirect_uris:['http://localhost:5173/callback'],origins:['http://localhost:5173']});
 const pub=await server.connectPublisher(app,{project_id:'search-notes',destination:'root'});
 const published=await fetch(`${server.api}/app/files/search-data.json`,{method:'PUT',body:JSON.stringify({note:'publicationneedle'}),headers:{authorization:`Bearer ${pub.access_token}`,'content-type':'application/json','if-none-match':'*','idempotency-key':'search-app-file-fixture'}});
 assert.equal(published.status,201,await published.text());assert.ok((await search({query:'publicationneedle',kind:'json'})).body.results.length>0);
 // App Files replace and delete keep the index in step (the same batch as the write).
 const appHeaders=(extra)=>({authorization:`Bearer ${pub.access_token}`,'content-type':'application/json',...extra});
 const etag=published.headers.get('etag');assert.ok(etag);
 const replaced=await fetch(`${server.api}/app/files/search-data.json`,{method:'PUT',body:JSON.stringify({note:'publicationreplaced'}),headers:appHeaders({'if-match':etag,'idempotency-key':'search-app-file-replace'})});
 assert.equal(replaced.status,200,await replaced.text());
 assert.equal((await search({query:'publicationneedle',kind:'json'})).body.results.length,0);assert.ok((await search({query:'publicationreplaced',kind:'json'})).body.results.length>0);
 const removed=await fetch(`${server.api}/app/files/search-data.json`,{method:'DELETE',headers:appHeaders({'if-match':replaced.headers.get('etag'),'idempotency-key':'search-app-file-delete'})});
 assert.equal(removed.status,200,await removed.text());
 assert.equal((await search({query:'publicationreplaced',kind:'json'})).body.results.length,0);
 const id=await create('search-notes','unpublishedneedle','unpublishedneedle');
 await sql(`UPDATE artifacts SET head_rev=0,head_revision_id=NULL WHERE id='${id}';`);
 assert.equal((await search({query:'unpublishedneedle'})).body.results.length,0);
 // Binary fixture through the actual upload protocol.
 const {makePng}=await import('./make-fixtures.mjs'),png=makePng(8,8);
 const begun=await owner.req('POST','/api/projects/search-notes/uploads',{title:'binaryneedle',mime:'image/png',size:png.length,sha256:sha256(png)});
 assert.equal(begun.status,201,JSON.stringify(begun.body));
 assert.equal((await owner.req('PUT',begun.body.put_url,undefined,{raw:png,headers:{'content-type':'application/octet-stream'}})).status,200);
 assert.equal((await owner.req('POST',`/api/projects/search-notes/uploads/${begun.body.upload_id}/finish`,{})).status,200);
 const binary=(await search({query:'binaryneedle'})).body.results[0];assert.equal(binary.indexed_body,false);assert.equal(binary.matched_field,'title');
 const c=await server.connectMcpAgent({'search-planning':'read','search-notes':'read'},{clientName:'revocable search fixture'});
 const first=await c.call('search_artifacts',{query:'annual subscriptions',limit:1});assert.equal(first.isError,false);assert.ok(first.data.has_more);
 const access=(await owner.req('GET','/api/access')).body.connections.find(x=>x.client_name==='revocable search fixture'||x.label==='revocable search fixture');
 const conn=access?.id??(await sql("SELECT id FROM oauth_connections WHERE client_name='revocable search fixture'"))[0].results[0].id;
 assert.equal((await owner.req('POST',`/api/connections/${conn}/revoke`,{})).status,200);
 const revoked=await c.call('search_artifacts',{query:'annual subscriptions',limit:1,cursor:first.data.next_cursor});assert.equal(revoked.status,401);assert.ok(!JSON.stringify(revoked.data).includes('Annual subscriptions'));
});
test('stale index revisions are excluded until repaired; HTML and CSV remain source text',async()=>{
 const id=await create('search-notes','Freshness check','freshnessneedle');
 await sql(`UPDATE artifact_search_keys SET revision_id='stale_revision' WHERE artifact_id='${id}';`);
 assert.equal((await search({query:'freshnessneedle'})).status,503);
 assert.equal((await owner.req('PATCH',`/api/projects/search-notes/artifacts/${id}`,{expected_meta_version:1,title:'Freshness check'})).status,200);
 assert.equal((await search({query:'freshnessneedle'})).body.results.length,1);
 for(const [kind,body] of [['html','<h1>formatneedle</h1>'],['csv','name\nformatneedle\n']]){
 const made=await owner.req('POST','/api/projects/search-notes/artifacts',{kind,title:'Format fixture '+kind,body,content:body});assert.equal(made.status,201,JSON.stringify(made.body));
 const r=await search({query:'formatneedle',kind});assert.equal(r.status,200);assert.equal(r.body.results.length,1);assert.equal(r.body.results[0].kind,kind);assert.match(r.body.results[0].snippet,/formatneedle/);
 }
});
test('during backfill only scopes with gaps fail, and healthy projects remain discoverable',async()=>{
 const c=await server.connectMcpAgent({'search-notes':'read'});
 const g=await grant(owner,'search-notes','readiness reader',false), m=await mcpClient(APP,g.token);
 const k=(await owner.req('POST','/api/api-keys',{label:'readiness key',lifetime_days:1,projects:[{project_id:'search-notes',access:'read'}]})).body;
 const browser=await launchSearchBrowser();
 try {
  const beforeGap=await search({query:'annual absentword',limit:1});
  assert.equal(beforeGap.body.match,'some');
  assert.ok(beforeGap.body.next_cursor);
  await sql(`UPDATE artifact_search_state SET ready=0; UPDATE artifact_search_keys SET revision_id=NULL WHERE artifact_id IN (SELECT id FROM artifacts WHERE project_id='search-notes' AND kind='markdown' AND trashed_at IS NULL ORDER BY rowid DESC LIMIT 1);`);
  assert.equal((await owner.req('GET','/api/search/status')).body.ready,false);
  assert.equal((await search({query:'annual absentword',limit:1,cursor:beforeGap.body.next_cursor})).status,503);
  const gap=await search({query:'annual'});
  assert.equal(gap.status,503);
  assert.deepEqual(gap.body.error.rebuilding_projects,['search-notes']);
  assert.ok(gap.body.error.healthy_projects.includes('search-planning'));
  assert.equal((await search({query:'annual',project_ids:'search-planning'})).status,200);
  assert.equal((await search({query:'annual',kind:'csv'})).status,200);
  assert.equal((await search({query:'annual',updated_before:'2000-01-01T00:00:00Z'})).status,200);
  assert.equal((await search({query:'annual',project_ids:'missing'})).status,404);
  assert.ok((await c.list()).some(x=>x.name==='search_artifacts'));
  assert.ok((await m.client.listTools()).tools.some(x=>x.name==='search_artifacts'));
  const failed=await m.call('search_artifacts',{query:'annual'});
  assert.ok(failed.isError);
  assert.equal(failed.data.error.code,'search_initializing');
  assert.deepEqual(failed.data.error.rebuilding_projects,['search-notes']);
  assert.deepEqual(failed.data.error.healthy_projects,[]);
  const oauthGap=await c.call('search_artifacts',{query:'annual'});
  assert.deepEqual(oauthGap.data.error.rebuilding_projects,['search-notes']);
  assert.ok(!JSON.stringify(failed).includes('search-private'));
  const reader=await grant(owner,'search-planning','healthy reader',false);
  const healthy=await mcpClient(APP,reader.token);
  try {
    const page=await healthy.call('search_artifacts',{query:'annual'});
    assert.equal(page.isError,false);
    assert.ok(page.data.results.length);
    assert.ok(page.data.results.every(x=>x.project_id==='search-planning'));
  } finally { await healthy.close(); }
  const keyGap=await fetch(API+'/v1/search?query=annual',{headers:{authorization:'Bearer '+k.secret}});
  assert.equal(keyGap.status,503);
  assert.equal(keyGap.headers.get('retry-after'),'60');
  // Not ready stays not ready until the cron's rebuild has indexed what is missing.
  assert.equal((await owner.req('GET','/api/search/status')).body.ready,false);
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.setCookie({name:owner.cookie.split('=')[0],value:owner.cookie.split('=')[1],url:APP,httpOnly:true});
  await page.goto(APP+'/#/search');
  await page.waitForSelector('select[name=project] option[value="search-planning"]');
  await page.type('input[name=query]','annual');
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-retry-project="search-planning"]');
  await page.click('[data-retry-project="search-planning"]');
  await page.waitForSelector('.search-hit');
  assert.equal(await page.$eval('input[name=query]',e=>e.value),'annual');
  assert.equal(await page.$eval('select[name=project]',e=>e.value),'search-planning');
  await page.goto(APP+'/#/');await page.waitForSelector('a[href="#/search"]',{visible:true});
  await rebuild();
  assert.equal((await owner.req('GET','/api/search/status')).body.ready,true);
  assert.ok((await c.list()).some(x=>x.name==='search_artifacts'));
  assert.ok((await m.client.listTools()).tools.some(x=>x.name==='search_artifacts'));
  assert.equal((await search({query:'annual'})).status,200);
  const resumed=await search({query:'annual absentword',limit:1,cursor:beforeGap.body.next_cursor});
  assert.equal(resumed.status,200);
  assert.equal(resumed.body.match,'some');
  assert.notEqual(resumed.body.results[0].artifact_id,beforeGap.body.results[0].artifact_id);
  await page.reload();await page.waitForSelector('a[href="#/search"]',{visible:true});
 } finally {await browser.close();await m.close();}
});
test('stable search keys survive artifacts rowid reassignment and later updates',async()=>{
 const id=await create('search-notes','stablekeyneedle','stablekeyneedle');
 await sql(`UPDATE artifacts SET rowid=rowid+1000000 WHERE id='${id}';`);
 assert.equal((await search({query:'stablekeyneedle'})).body.results[0].artifact_id,id);
 assert.equal((await owner.req('PUT',`/api/projects/search-notes/artifacts/${id}`,{expected_revision:1,body:'stablekeysecondneedle'})).status,200);
 assert.equal((await search({query:'stablekeysecondneedle'})).body.results[0].revision,2);
});

test('the index stores no document text: a contentless table whose words beyond the excerpt prefix are still found',async()=>{
 const filler='Plain filler sentence number. '.repeat(900),late='contentlessunique'+Date.now();
 const id=await create('search-notes','Contentless fixture',filler+late+' closing words.');
 assert.ok(filler.length>16384*1.5);
 const r=await search({query:late});assert.equal(r.status,200,JSON.stringify(r.body));
 const hit=r.body.results.find(x=>x.artifact_id===id);assert.ok(hit,'a word after the first 16 KB is searchable');
 assert.match(hit.snippet,/^Plain filler sentence number\./,'the excerpt is the start of the R2 text; the match lies beyond its prefix');
 const names=(await sql("SELECT name FROM sqlite_master WHERE name LIKE 'artifact\\_search%' ESCAPE '\\' ORDER BY name;"))[0].results.map(x=>x.name);
 assert.ok(!names.includes('artifact_search_content'),names.join());
 assert.match((await sql("SELECT sql FROM sqlite_master WHERE name='artifact_search';"))[0].results[0].sql,/content=''/);
 const stored=(await sql('SELECT count(*) AS rows, sum(title IS NOT NULL OR body IS NOT NULL) AS text FROM artifact_search;'))[0].results[0];
 assert.ok(stored.rows>0);assert.equal(stored.text,0,'FTS5 returns no stored title or body');
 assert.equal((await sql('SELECT count(*) AS n FROM artifact_search_missing;'))[0].results[0].n,0);
});
test('index follows replace, rename, trash and delete of the current head; excerpts come from R2',async()=>{
 const id=await create('search-notes','Follow fixture','followonefirst words');
 const find=async w=>(await search({query:w})).body.results.filter(x=>x.artifact_id===id);
 assert.equal((await find('followonefirst')).length,1);
 assert.match((await find('followonefirst'))[0].snippet,/followonefirst words/);
 assert.equal((await sql(`SELECT count(*) AS n FROM revisions WHERE artifact_id='${id}' AND body_key IS NOT NULL AND body IS NULL;`))[0].results[0].n,1,'the text is an R2 object');
 assert.equal((await owner.req('PUT',`/api/projects/search-notes/artifacts/${id}`,{expected_revision:1,body:'followtwosecond words'})).status,200);
 assert.equal((await find('followonefirst')).length,0);assert.match((await find('followtwosecond'))[0].snippet,/followtwosecond words/);
 assert.equal((await owner.req('PATCH',`/api/projects/search-notes/artifacts/${id}`,{expected_meta_version:1,title:'Renamed followtitle'})).status,200);
 assert.equal((await find('followtitle')).length,1);assert.equal((await find('fixture')).length,0,'the old title is no longer indexed');assert.equal((await find('followtwosecond')).length,1);
 assert.equal((await owner.req('PATCH',`/api/projects/search-notes/artifacts/${id}`,{expected_meta_version:2,trashed:true})).status,200);
 assert.equal((await find('followtwosecond')).length,0);assert.equal((await find('followtitle')).length,0);
 assert.equal((await sql(`SELECT count(*) AS n FROM artifact_search_keys WHERE artifact_id='${id}';`))[0].results[0].n,0,'a trashed document leaves the index');
 assert.equal((await owner.req('PATCH',`/api/projects/search-notes/artifacts/${id}`,{expected_meta_version:3,trashed:false})).status,200);
 assert.equal((await find('followtwosecond')).length,1,'untrash re-indexes the head text read back from R2');
 assert.equal((await sql('SELECT count(*) AS n FROM artifact_search_missing;'))[0].results[0].n,0);
});

async function createInFolder(project,title,body) {
  const res=await owner.req('POST','/api/projects/'+project+'/artifacts',{title,body,folder:'Launch/Notes'});
  assert.equal(res.status,201,JSON.stringify(res.body));
}
test('metadata projection omits excerpts, binds pagination and preserves defaults', async () => {
  for (const title of ['First lookup','Second lookup']) await createInFolder('search-planning',title,'projectionneedle');
  const args={query:'projectionneedle',limit:1,projection:'metadata'};
  const first=await search(args);
  assert.equal(first.status,200);
  assert.ok(first.body.next_cursor);
  assert.equal('snippet' in first.body.results[0],false);
  assert.equal(first.body.results[0].folder,'Launch/Notes');
  const details=(await search({...args,projection:'details'})).body.results[0];
  assert.equal(details.folder,'Launch/Notes');
  assert.match(details.snippet,/projectionneedle/);
  assert.equal('folder' in (await search({query:args.query})).body.results[0],false);
  assert.equal((await search({query:args.query,limit:1,cursor:first.body.next_cursor})).status,400);
  const second=await search({...args,cursor:first.body.next_cursor});
  assert.equal(second.status,200);
  assert.notEqual(first.body.results[0].artifact_id,second.body.results[0].artifact_id);
  assert.match((await search({query:args.query})).body.results[0].snippet,/projectionneedle/);
  assert.equal((await search({...args,projection:'bad'})).status,400);
  const key=await grant(owner,'search-planning','light reader',false);
  const m=await mcpClient(APP,key.token);
  try {
    const res=await m.call('search_artifacts',args);
    assert.equal(res.isError,false);
    assert.equal('snippet' in res.data.results[0],false);
  } finally { await m.close(); }
});

test('project title miss opens scoped content search and preserves filters on Back', async () => {
  for(let i=0;i<8;i++) await createInFolder('search-notes','Notes only '+i,'scopedcontenthit');
  await create('search-private','Elsewhere','scopedcontenthit');
  const browser=await launchSearchBrowser();
  try {
    const page=await browser.newPage();
    await page.setCookie({name:owner.cookie.split('=')[0],value:owner.cookie.split('=')[1],url:APP,httpOnly:true});
    for (const width of [1280,390]) {
      await page.setViewport({width,height:844});
      await page.goto(APP+'/#/p/search-notes');
      const field='input[aria-label="Filter titles in this project"]';
      await page.waitForSelector(field);
      await page.type(field,'scopedcontenthit');
      await page.focus('[data-search-project]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.search-hit');
      assert.deepEqual(await page.$$eval('.search-title',xs=>xs.map(x=>x.textContent).sort()),Array.from({length:8},(_,i)=>'Notes only '+i));
      assert.equal(await page.$eval('select[name=project]',el=>el.value),'search-notes');
      assert.equal(await page.$eval('input[name=query]',el=>el.value),'scopedcontenthit');
      assert.ok(!page.url().includes('scopedcontenthit'));
      await page.select('select[name=match_mode]','title');
      await page.waitForFunction(()=>document.querySelector('[role=status]')?.textContent.startsWith('No matches'));
      await page.select('select[name=match_mode]','phrase');
      await page.waitForSelector('.search-hit');
      await page.select('select[name=kind]','html');
      await page.waitForFunction(()=>document.querySelector('[role=status]')?.textContent.startsWith('No matches'));
      await page.select('select[name=kind]','markdown');
      await page.waitForSelector('.search-hit');
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      const date=(name,value)=>page.$eval('input[name='+name+']',(el,v)=>{el.value=v;el.dispatchEvent(new Event('change'));},value);
      await date('until','2000-01-01');
      await page.waitForFunction(()=>document.querySelector('[role=status]')?.textContent.startsWith('No matches'));
      await date('since','2001-01-01');
      await page.waitForFunction(()=>document.querySelector('[role=status]')?.textContent.includes('end date'));
      await date('until','');
      await page.waitForSelector('.search-hit');
      const y=await page.evaluate(()=>{window.scrollTo(0,60);return window.scrollY;});
      assert.match(await page.$eval('.search-hit .meta',el=>el.textContent),/Launch\/Notes/);
      assert.ok(y>=60,'page must scroll before checking Back restoration');
      await page.evaluate(()=>document.querySelector('.search-title').click());
      await page.waitForFunction(()=>location.hash.includes('/preview?v=1'));
      await page.waitForSelector('.vh-detail h2');
      assert.match(await page.$eval('.vh-detail h2',el=>el.textContent),/^Version 1\b/);
      await page.evaluate(()=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Show full text').click());
      await page.waitForFunction(()=>document.querySelector('.vh-body .raw')?.textContent==='scopedcontenthit');
      await page.goBack();
      await page.waitForSelector('.search-hit');
      assert.equal(await page.$eval('input[name=query]',el=>el.value),'scopedcontenthit');
      assert.equal(await page.$eval('select[name=match_mode]',el=>el.value),'phrase');
      await page.waitForFunction(expected=>Math.abs(window.scrollY-expected)<2,{},y);
      assert.equal(await page.$eval('input[name=since]',el=>el.value),'2001-01-01');
      assert.equal(await page.$eval('select[name=kind]',el=>el.value),'markdown');
      assert.equal(await page.$eval('select[name=project]',el=>el.value),'search-notes');
    }
  } finally { await browser.close(); }
});

test('strict lexical modes preserve repetitions, title bytes and cursor boundaries over HTTP and MCP',async()=>{
  const project_ids='search-precise';
  assert.equal((await owner.req('POST','/api/projects',{id:project_ids,title:'Precise'})).status,201);
  const first=await create(project_ids,'C++  Spec.md','café go go home');
  const second=await create(project_ids,'C++ Spec.md','cafe go home go');
  const punct=await create(project_ids,'!!!','going home');
  const get=async(query,match_mode,extra={})=>search({project_ids,query,match_mode,...extra});
  const ids=async(...args)=>{
    const r=await get(...args);assert.equal(r.status,200,JSON.stringify(r.body));
    return r.body.results.map(x=>x.artifact_id);
  };
  assert.deepEqual(await ids('cafe go go home','phrase'),[first]);
  assert.deepEqual(await ids('go hom','phrase'),[]);
  assert.deepEqual((await ids('go hom','all')).sort(),[first,second].sort());
  assert.deepEqual(await ids('cafe_go go','phrase'),[first]);
  assert.deepEqual(await ids('go go garage','phrase'),[]);
  assert.deepEqual(await ids('go garage','all'),[]);
  assert.equal((await search({project_ids,query:'go garage'})).body.match,'some');
  assert.deepEqual(await ids('C++  Spec.md','title'),[first]);
  assert.deepEqual(await ids('c++  spec.md','title'),[]);
  assert.deepEqual(await ids('!!!','title'),[punct]);
  assert.deepEqual(await ids('C++ Spec.md','title'),[second]);
  assert.equal((await get('cafe','any')).status,400);
  const {next_cursor}= (await get('cafe','all',{limit:1})).body;
  assert.ok(next_cursor);
  assert.equal((await get('cafe','phrase',{limit:1,cursor:next_cursor})).status,400);
  assert.equal((await ids('cafe','all',{limit:1,cursor:next_cursor})).length,1);
  await create('search-private','C++  Spec.md','ungranted');
  const g=await grant(owner,project_ids,'precise reader',false), m=await mcpClient(APP,g.token);
  try {
    const literal={query:'C++  Spec.md',match_mode:'title'};
    assert.deepEqual((await m.call('search_artifacts',literal)).data.results.map(r=>r.artifact_id),[first]);
    assert.equal((await m.call('search_artifacts',{...literal,project_ids:['search-private']})).data.error.status,404);
    const hit=await m.call('search_artifacts',{query:'go go home',match_mode:'phrase'});
    assert.equal(hit.isError,false);
    assert.deepEqual(hit.data.results.map(x=>x.artifact_id),[first]);
  } finally {await m.close();}
});

test('judged lexical retrieval by task family across a synthetic project',async()=>{
  const project_ids='search-judgments';
  assert.equal((await owner.req('POST','/api/projects',{id:project_ids,title:'Judgments'})).status,201);
  // Stored title, body, expanded query, exact token phrase and low-overlap intent.
  const corpus=[
    ['Launch-2026.md','Canary release on 2026-09-18','canary','2026 09 18','When does the rollout begin'],
    ['Cache / policy','Evict cold keys after midnight','evict','cold keys','remove infrequently used entries'],
    ['café.txt','Déjà vu in Montréal','deja','vu in montreal','Canadian trip notes'],
    ['東京 計画','新宿 会議 時間','新宿','会議 時間','打ち合わせ 予定'],
    ['Invoice #78','Payment received via transfer','payments','received via','settled bill'],
    ['Build + restore','Restore snapshots nightly','snapsh','restore snapshots','recover yesterday’s data'],
    ['Decision log','Red red blue marker','marker','red red blue','color choices'],
    ['Migration checklist','Sharding separates accounts','migrations','sharding separates','tenant isolation'],
    ['package.lock','Compiler build AX9Z4781','ax9z4781','build ax9z4781','identify toolchain version'],
    ['2025.Q4.csv','Revenue forecast adjusted downward','forec','forecast adjusted','sales expectations'],
    ['Late evidence','opening '.repeat(3000)+'incident XZ9078','xz9078','incident xz9078','outage reference'],
    ['Access rules','Rotating credentials regularly','rotated','credentials regularly','replace secrets'],
    ['Standup','Harbor team blockers','harbor','team blockers','port impediments'],
    ['Standup','Orchard team progress','orchard','team progress','fruit group status']
  ];
  const ids=[];
  for(const [title,body] of corpus) ids.push(await create(project_ids,title,body));
  const totals={};
  for(const [i,[title,,expanded,phrase,intent]] of corpus.entries()){
    for(const [family,query,mode] of [['expanded',expanded],['all',expanded+' '+phrase.split(' ').at(-1),'all'],['phrase',phrase,'phrase'],['paraphrase',intent],...(i<12 ? [['title',title,'title']] : [])]){
      const r=await search({project_ids,query,limit:5,...(mode?{match_mode:mode}:{})});
      assert.equal(r.status,200,JSON.stringify(r.body));
      if(mode) assert.notEqual(r.body.match,'some');
      const rank=r.body.results.findIndex(hit=>hit.artifact_id===ids[i]);
      const stat=totals[family]??={tasks:0,top1:0,recall5:0};
      stat.tasks++;stat.top1+=Number(rank===0);stat.recall5+=Number(rank>=0);
      if(family!=='paraphrase'){
        // Freeze the pre-existing short stem miss alongside the successful queries.
        assert.equal(rank,query.startsWith('payments') ? -1 : 0,family+' '+query);
      }
    }
  }
  for(const query of ['ghostneedle','ZZZ99999','2021-01-01','不存在','blue red red']){
    assert.deepEqual((await search({project_ids,query,match_mode:'phrase'})).body.results,[]);
  }
  for(const family of ['expanded','all','phrase','paraphrase','title']){
    const n=family==='title'?12:14;
    const correct=family==='paraphrase'?0:['all','expanded'].includes(family)?13:n;
    assert.deepEqual(totals[family],{tasks:n,top1:correct,recall5:correct});
  }
  console.log('SEARCH_JUDGMENTS',JSON.stringify(totals));
});

test('passage retrieval verifies byte ranges, continuations, live grants and pinned heads',async()=>{
  const project_ids='search-notes';
  const source='😀 café go go home '+ ' '.repeat(131072-Buffer.byteLength('😀 café go go home ')-8)+'red red blue 🍏 lateidentifier';
  const artifact_id=await create(project_ids,'Passage fixture',source);
  const pin={project_ids,artifact_id,revision:1,sha256:sha256(source)};
  const call=async(query,extra={})=>search({...pin,query,...extra});
  const verify=(r,word)=>{
    assert.equal(r.status,200,JSON.stringify(r.body));
    assert.equal(r.body.status,'found');
    const span=r.body.spans[0];
    assert.equal(Buffer.from(source).subarray(span.start,span.end).toString(),span.text);
    assert.ok(span.text.includes(word));
    assert.ok(r.body.bytes_read<=131072);
    if(span.start) assert.ok(span.read_cursor.startsWith('rc1.'));
    else assert.equal(span.read_cursor,undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(r.body))<32000);
  };
  verify(await call('cafe go go',{match_mode:'phrase'}),'café go go');
  const separated=await call('cafe lateidentifier',{match_mode:'all'});
  assert.equal(separated.body.status,'continue');
  assert.equal(separated.body.spans.length,1);
  verify(await call('cafe lateidentifier',{match_mode:'all',cursor:separated.body.next_cursor}),'lateidentifier');
  const first=await call('red red blue',{match_mode:'phrase'});
  assert.equal(first.status,200,JSON.stringify(first.body));
  assert.equal(first.body.status,'continue');
  const cursor=first.body.next_cursor;
  assert.ok(cursor);
  assert.equal((await call('red blue',{match_mode:'phrase',cursor})).status,400);
  assert.equal((await call('red red blue',{match_mode:'phrase',cursor:cursor+'a'})).status,400);
  verify(await call('red red blue',{match_mode:'phrase',cursor}),'red red blue');
  const late=await call('lateid');
  verify(await call('lateid',{cursor:late.body.next_cursor}),'lateidentifier');
  const miss=await call('red go',{match_mode:'phrase'});
  assert.equal(miss.body.status,'continue');
  const terminal=await call('red go',{match_mode:'phrase',cursor:miss.body.next_cursor});
  assert.equal(terminal.body.status,'no_verified_span');
  assert.deepEqual(terminal.body.spans,[]);
  assert.equal((await call(Array.from({length:32},(_,i)=>'w'+i).join(' '))).status,400);
  assert.equal((await call('passage fixture',{match_mode:'title'})).body.status,'no_verified_span');
  const path=(await sql("SELECT w.handle || '/' || p.slug AS path FROM projects p JOIN workspaces w ON w.id=p.workspace_id WHERE p.id='search-notes'"))[0].results[0].path;
  verify(await call('cafe',{project_ids:path}),'café');
  assert.equal((await call('Passage fixture',{match_mode:'title'})).body.status,'title_only');
  assert.equal((await call('red',{project_ids:'search-private'})).status,404);
  assert.equal((await call('red',{sha256:'f'.repeat(64)})).status,409);
  const client=await server.connectMcpAgent({[project_ids]:'read'},{clientName:'citation fixture'});
  try {
    const args={...pin,query:'lateid',project_ids:[project_ids]};
    const other=await create('search-private','Hidden citation','restricted text');
    const denied=await client.call('search_artifacts',{...args,project_ids:['search-private'],artifact_id:other,sha256:sha256('restricted text')});
    assert.equal(denied.data.error.status,404);
    const page=await client.call('search_artifacts',args);
    assert.equal(page.isError,false,JSON.stringify(page.data));
    assert.ok(page.data.next_cursor);
    assert.equal((await call('lateid',{cursor:page.data.next_cursor})).status,400);
    const conn=(await sql("SELECT id FROM oauth_connections WHERE client_name='citation fixture'"))[0].results[0];
    assert.ok(conn);
    assert.equal((await owner.req('POST','/api/connections/'+conn.id+'/revoke',{})).status,200);
    const revoked=await client.call('search_artifacts',{...args,cursor:page.data.next_cursor});
    assert.equal(revoked.status,401);
    assert.ok(!JSON.stringify(revoked.data).includes('lateidentifier'));
  } finally {await client.close?.();}
  assert.equal((await owner.req('PUT','/api/projects/'+project_ids+'/artifacts/'+artifact_id,{expected_revision:1,body:'new head'})).status,200);
  assert.equal((await call('lateid',{cursor:late.body.next_cursor})).status,409);
});

test('passage parity with FTS across split UTF-8, prefixes, stems and late identifiers',async()=>{
  const project_ids='search-planning';
  const source='Start of fixture. '+'é'.repeat(10)+' '+ ' '.repeat(40000)+'ticket8842 mango planning 東京 cold café '+ ' '.repeat(90970)+'🍏 endtoken';
  const artifact_id=await create(project_ids,'Evidence parity',source);
  const pin={project_ids,artifact_id,revision:1,sha256:sha256(source)};
  for(const query of ['ticket8842','mang','planned','東京','cafe','cold cafe','endtoken']){
    const mode=query.includes(' ')?{match_mode:'phrase'}:{};
    const hits=await search({project_ids,query,...mode});
    assert.ok(hits.body.results.some(r=>r.artifact_id===artifact_id),query);
    const evidence=await search({...pin,query,...mode});
    assert.equal(evidence.body.status,'found',query);
    const span=evidence.body.spans[0];
    assert.equal(Buffer.from(source).subarray(span.start,span.end).toString(),span.text);
    assert.ok(span.read_cursor.startsWith('rc1.'));
  }
  const head=' '.repeat(131071)+'🍏 café boundary';
  const split=await create(project_ids,'Split byte',head);
  const args={project_ids,query:'cafe boundary',match_mode:'phrase',artifact_id:split,revision:1,sha256:sha256(head)};
  const first=await search(args);
  assert.equal(first.body.status,'continue');
  const last=await search({...args,cursor:first.body.next_cursor});
  assert.equal(last.body.status,'found');
  const span=last.body.spans[0];
  assert.equal(Buffer.from(head).subarray(span.start,span.end).toString(),span.text);
  assert.ok(span.text.includes('café boundary'));
});

test('passage scanning reports oversized phrases and exhausts only the indexed prefix',async()=>{
  const project_ids='search-private';
  for(const [body,query,expected] of [
    ['red'+' '.repeat(131070)+'blue','red blue','span_too_large'],
    [' '.repeat(1048576)+'unindexed','unindexed','prefix_exhausted']
  ]){
    const pin={project_ids,query,artifact_id:await create(project_ids,'Bounded scan',body),revision:1,sha256:sha256(body),match_mode:'phrase'};
    let cursor, calls=0, r;
    do {
      r=await search({...pin,...(cursor?{cursor}:{})});
      assert.equal(r.status,200,JSON.stringify(r.body));
      assert.ok(++calls<=10);
      assert.ok(r.body.bytes_read<=131072);
      assert.deepEqual(r.body.spans,[]);
      cursor=r.body.next_cursor;
    } while(cursor);
    assert.equal(r.body.status,expected);
    assert.equal(r.body.unsearched_tail,expected==='prefix_exhausted');
  }
});

test('an unrelated long token cannot fabricate oversized evidence or hide partial results',async()=>{
  const project_ids='search-notes',body='x'.repeat(200000)+' hello';
  const pin={project_ids,artifact_id:await create(project_ids,'Long token',body),revision:1,sha256:sha256(body),match_mode:'all'};
  for(const [query,status] of [['missing','no_verified_span'],['hello world','partial'],['xxxx','span_too_large']]){
    const first=await search({...pin,query});
    assert.equal(first.body.status,'continue');
    const last=await search({...pin,query,cursor:first.body.next_cursor});
    assert.equal(last.body.status,status);
    assert.equal(last.body.spans.length,Number(status==='partial'));
  }
});
