// Real local workerd D1 metadata; no Cloud CPU/billing claim and no remote I/O.
import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs';import{createHash,randomUUID,timingSafeEqual}from'node:crypto';
import{unstable_splitSqlQuery}from'wrangler';
import{localAdminRuntime}from'../scripts/lib/local-admin-runtime.mjs';
import{RESET_V1_SQL_SHA256}from'../src/lib/prelaunch-reset-schema.js';
import{memberSession,csrfToken}from'../src/lib/auth-session.js';
import{fencedRequest}from'../src/lib/prelaunch-reset-fence.js';
import{prepareUpload,putUpload}from'../src/api/uploads.js';
import{createDirectCase}from'../src/api/cases.js';import{reviewAdminCase}from'../src/api/admin.js';
import{EXACT_REVIEW_MATCH}from'../src/lib/case-exact-classification.js';
import{observeUploadCost}from'./helpers/upload-cost-observer.mjs';
crypto.subtle.timingSafeEqual??=(a,b)=>timingSafeEqual(Buffer.from(a),Buffer.from(b));
const origin='https://voteproof.example',bytes=new Uint8Array([1,2,3]);
const compact=c=>({read:c.rows_read,written:c.rows_written,trips:c.trips,metadata_complete:c.rows_metadata_complete,r2:c.r2});
const previousReviewMatch=`SELECT other.case_internal_id id,other.case_id,other.version
 FROM case_verified_sha256_sources own JOIN case_verified_sha256_sources other
 ON other.member_id=own.member_id AND other.campaign_id=own.campaign_id AND other.sha256=own.sha256
 WHERE own.case_internal_id=? AND own.status='pending' AND other.case_internal_id<>own.case_internal_id
 AND other.status IN('approved','completed')
 AND EXISTS(SELECT 1 FROM case_sha256_control WHERE id=1 AND enabled=1)`;

// Same member and campaign, with unrelated hashes. These proofs are local seed
// metadata, so the test measures D1 without generating test R2 traffic.
async function seedApprovedHistory(db,memberId,count){
 const sequence=`WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM history WHERE n<?)`;
 const at='2026-10-29T00:00:00.000Z';
 await db.batch([
  db.prepare(sequence+` INSERT INTO proof_upload_intents(session_id,proof_id,object_key,campaign_id,member_id,content_type,size,expected_sha256,created_at,expires_at,grant_expires,completion_mode)
   SELECT 'history-'||n,'history-file-'||n,'local/history/'||n,'LOCAL-TEST',?,'image/png',3,printf('%064x',n),?,'2100-01-01T00:00:00.000Z',4102444800,'direct' FROM history`).bind(count,memberId,at),
  db.prepare(sequence+` INSERT INTO cases(id,case_id,created_at,updated_at,nickname,player_id,campaign_id,vote_type,vote_date,query_key_hash,upload_intent_id,member_id,source,status)
   SELECT 'history-case-'||n,'VP-20261029-'||printf('%016d',n),?,?,'Synthetic','Synthetic','LOCAL-TEST','Solo','2026-10-29',printf('%064x',n),'history-'||n,?,'member','approved' FROM history`).bind(count,at,at,memberId),
  db.prepare(sequence+` INSERT INTO case_files(id,case_id,object_key,content_type,size,etag,created_at,upload_intent_id)
   SELECT 'history-file-'||n,'history-case-'||n,'local/history/'||n,'image/png',3,'history-etag-'||n,?,'history-'||n FROM history`).bind(count,at)
 ]);
}

async function compareReviewLookup(db,caseId,referenceId){
 const {id}=await db.prepare('SELECT id FROM cases WHERE case_id=?').bind(caseId).first();
 const order=' ORDER BY other.created_at,other.case_internal_id LIMIT 1';
 const before=await db.prepare(previousReviewMatch+order).bind(id).all();
 const after=await db.prepare(EXACT_REVIEW_MATCH+order).bind(id).all();
 assert.equal(before.results[0]?.case_id,referenceId);
 assert.deepEqual(after.results,before.results);
 assert.ok(after.meta.rows_read<100 && after.meta.rows_read*10<before.meta.rows_read,
  JSON.stringify({before:before.meta.rows_read,after:after.meta.rows_read}));
 assert.equal(after.meta.rows_written,0);
 return {before:before.meta.rows_read,after:after.meta.rows_read};
}

test('local native D1: pending policy costs, automatic review and atomic Trigger rollback',async t=>{
 const h=await localAdminRuntime({directIntent:true}),l=h.local;t.after(()=>l.runtime.dispose());
 const actor=await h.identity({role:'admin'});let db=l.db;
 await db.prepare("UPDATE campaigns SET points_per_proof=3,daily_limit=NULL WHERE campaign_id='LOCAL-TEST'").run();
 const install=sql=>db.batch(unstable_splitSqlQuery(sql).map(s=>db.prepare(s)));
 await install(fs.readFileSync('migrations-storage-policy/0001_observe_capacity.sql','utf8'));
 await db.prepare("UPDATE storage_capacity SET upload_policy='observe',trusted_until=0").run();
 const historySize=2000;
 await seedApprovedHistory(db,actor.memberId,historySize);
 await install(fs.readFileSync('migrations-reset-v1/0001_reset_fence.sql','utf8'));
 await db.prepare('INSERT INTO prelaunch_reset_schema_versions VALUES(1,?,?)').bind(RESET_V1_SQL_SHA256,new Date().toISOString()).run();
 await db.prepare("UPDATE prelaunch_reset_control SET epoch=1,mode='open'").run();
 await install(fs.readFileSync('migrations-exact-classification/0001_case_sha256.sql','utf8'));
 const upgrade=fs.readFileSync('migrations-exact-pending-classification/0001_pending_duplicate.sql','utf8');
 const oldTrigger=(await db.prepare("SELECT sql FROM sqlite_master WHERE name='case_sha_decision_insert'").first()).sql;
 await assert.rejects(()=>db.batch([...unstable_splitSqlQuery(upgrade).map(s=>db.prepare(s)),db.prepare('SELECT * FROM local_missing_table')]));
 assert.equal((await db.prepare("SELECT sql FROM sqlite_master WHERE name='case_sha_decision_insert'").first()).sql,oldTrigger);
 const upgradeCost=await install(upgrade);
 const readApprovalGuard=async()=>(await db.prepare("SELECT sql FROM sqlite_master WHERE name='case_sha_approval_guard'").first()).sql;
 const previousApprovalGuard=await readApprovalGuard();
 const indexedApproval=fs.readFileSync('migrations-exact-classification/0002_indexed_approval_guard.sql','utf8');
 await assert.rejects(()=>db.batch([
  ...unstable_splitSqlQuery(indexedApproval).map(s=>db.prepare(s)),db.prepare('SELECT * FROM local_missing_table'),
 ]));
 assert.equal(await readApprovalGuard(),previousApprovalGuard);
 await l.setAuthConfig({PRELAUNCH_RESET_FENCE_ENABLED:'true',STORAGE_CAPACITY_ENFORCEMENT:'disabled',EXACT_DUPLICATE_CLASSIFICATION_ENABLED:'true',GOOGLE_DRIVE_BACKUP_ENABLED:'true',DRIVE_BACKUP_RELAY_SECRET:'a'.repeat(64)});
 db=l.db;const env={...l.authConfig,DB:l.db,PROOFS_BUCKET:l.bucket};
 await fencedRequest(env,new Request(origin+'/api/local-policy',{method:'POST'}),async e=>{await e.DB.prepare('UPDATE case_sha256_control SET enabled=1,version=version+1 WHERE id=1').run();return Response.json({ok:true});});
 const session=await memberSession(new Request(origin,{headers:actor.headers}),env);actor.headers['X-CSRF-Token']=await csrfToken(session,{...env,PRELAUNCH_RESET_CONTEXT:{epoch:1}});
 const request=(path,body,extra={})=>new Request(origin+path,{method:'POST',headers:{...actor.headers,'Content-Type':'application/json',...extra},body:JSON.stringify(body)});
 const measure=async(handler,req,{legacyWriter=false,exact=true}={})=>{
  const raw=env.DB;
  const localEnv={...env,EXACT_DUPLICATE_CLASSIFICATION_ENABLED:exact?'true':'false',DB:legacyWriter?{prepare(sql){return raw.prepare(sql.includes('INSERT INTO case_sha256_decisions')?sql.replace("m.status IN('approved','completed','pending') THEN 'exact_duplicate'","m.status IN('approved','completed') THEN 'exact_duplicate' WHEN m.status='pending' THEN 'pending_match'"):sql);},batch:xs=>raw.batch(xs)}:raw};
  const o=observeUploadCost(localEnv);const value=await o.run(e=>fencedRequest(e,req,scoped=>handler(scoped,new URL(req.url),req)));assert.equal(o.count.rows_metadata_complete,true);
  return{value,cost:compact(o.count)};
 };
 async function proof(legacyWriter=false,image=bytes){
  const digest=createHash('sha256').update(image).digest('hex');
  const p=await measure(prepareUpload,request('/api/uploads/prepare',{storage_version:2,completion_mode:'direct',campaign_id:'LOCAL-TEST',turnstile_token:'synthetic',files:[{name:'x.png',type:'image/png',size:image.length,algorithm:'sha256',sha256:digest}]}));
  const put=await measure(putUpload,new Request(p.value.uploads[0].upload_url,{method:'PUT',headers:{...actor.headers,...p.value.uploads[0].headers,'Content-Length':String(image.length)},body:image}));
  const c=await measure(createDirectCase,request('/api/cases/direct',{campaign_id:'LOCAL-TEST',vote_date:new Date().toISOString().slice(0,10),upload_session:{session_id:p.value.session_id,keys:[p.value.uploads[0].key]}},{'Idempotency-Key':randomUUID()}),{legacyWriter});
  const total={read:0,written:0,trips:0,r2:{head:0,get:0,put:0,delete:0}};for(const x of[p,put,c]){for(const k of['read','written','trips'])total[k]+=x.cost[k];for(const k of Object.keys(total.r2))total.r2[k]+=x.cost.r2[k];}
  return{...c,total};
 }
 const root=await proof(),historical=await proof(true),current=await proof();
 assert.equal(historical.value.status,'pending');assert.equal(current.value.status,'duplicate');
 const miss=await compareReviewLookup(db,root.value.case_id);
 const normal=await measure(reviewAdminCase,request('/api/admin/cases/'+root.value.case_id+'/review',{action:'approve',expected_version:0}));
 const hit=await compareReviewLookup(db,historical.value.case_id,root.value.case_id);
 const lookup={approved_history:historySize,hit,miss};
 console.log('LOCAL_NATIVE_EXACT_REVIEW_LOOKUP '+JSON.stringify(lookup));
 const duplicate=await measure(reviewAdminCase,request('/api/admin/cases/'+historical.value.case_id+'/review',{action:'approve',expected_version:0}));
 assert.equal(duplicate.value.status,'duplicate');assert.equal(duplicate.value.points_awarded,0);
 assert.equal((await db.prepare('SELECT COUNT(*) n FROM point_transactions').first()).n,1);
 assert.equal((await db.prepare("SELECT COUNT(*) n FROM prelaunch_reset_operations WHERE state='unknown'").first()).n,0);
 assert.equal(historical.total.written,current.total.written,'no extra daily writes for pending duplicate classification');
 await install(indexedApproval);
 const stored=await readApprovalGuard();
 assert.notEqual(stored,previousApprovalGuard);
 assert.ok(stored.includes(EXACT_REVIEW_MATCH.replace('WHERE id=?','WHERE id=NEW.id')));
 const anotherRoot=await proof(false,new Uint8Array([4,5,6]));
 const indexed=await measure(reviewAdminCase,request('/api/admin/cases/'+anotherRoot.value.case_id+'/review',{action:'approve',expected_version:0}));
 assert.equal(indexed.value.status,normal.value.status);
 assert.equal(indexed.value.points_awarded,normal.value.points_awarded);
 assert.deepEqual({...indexed.cost,read:0},{...normal.cost,read:0});
 assert.ok(indexed.cost.read<150 && indexed.cost.read*10<normal.cost.read,
  JSON.stringify({before:normal.cost,after:indexed.cost}));
 assert.deepEqual(await db.prepare('SELECT COUNT(*) n,SUM(points) points FROM point_transactions').first(),{n:2,points:6});
 const approval={before:normal.cost,after:indexed.cost};
 console.log('LOCAL_NATIVE_EXACT_APPROVAL '+JSON.stringify(approval));
 const evidence={fixture:'single synthetic member/Campaign; local workerd only',review_lookup:lookup,root:root.total,old_pending_match:historical.total,new_pending_duplicate:current.total,normal_approval:normal.cost,indexed_approval:indexed.cost,automatic_duplicate_review:duplicate.cost,upgrade:upgradeCost.map(r=>({read:r.meta.rows_read,written:r.meta.rows_written})),cloud_cpu:'UNKNOWN'};
 fs.mkdirSync('.wrangler',{recursive:true});fs.writeFileSync('.wrangler/pending-exact-cost.json',JSON.stringify(evidence,null,2));console.log('LOCAL_NATIVE_PENDING_EXACT_COST '+JSON.stringify(evidence));
});
