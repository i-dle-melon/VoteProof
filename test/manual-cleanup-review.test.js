import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import{randomUUID}from'node:crypto';
import{embeddedCaseRuntime,origin}from'./helpers/embedded-case-runtime.mjs';
import{installResetExtensionLocal}from'../scripts/lib/prelaunch-selective-reset.mjs';
import{memberSession,csrfToken}from'../src/lib/auth-session.js';
import{storageSignature,shaBytes,coldContext}from'../src/lib/cold-storage.js';
import{fencedRequest}from'../src/lib/prelaunch-reset-fence.js';
import{publicLeaderboardData}from'../src/lib/public-leaderboards.js';
import{Miniflare,convertV4MiniflareOptions}from'miniflare';
import{unstable_splitSqlQuery}from'wrangler';
import{unfinishedExport}from'../src/lib/manual-r2-cleanup.js';
const ago=n=>new Date(Date.now()-86400000*n).toISOString();

test('native cleanup confirmation skips expired export items and still blocks live unfinished packages',async t=>{
 const runtime=new Miniflare(convertV4MiniflareOptions({
  modules:true,script:'export default{fetch(){return new Response("local")}}',
  compatibilityDate:'2026-10-07',d1Databases:['DB'],
 }));
 t.after(()=>runtime.dispose());
 const db=await runtime.getD1Database('DB');
 const schema=fs.readFileSync('migrations/0016_admin_image_exports.sql','utf8');
 await db.batch([
  db.prepare('CREATE TABLE members(member_id TEXT PRIMARY KEY)'),
  db.prepare("INSERT INTO members VALUES('local-owner')"),
  ...unstable_splitSqlQuery(schema).map(sql=>db.prepare(sql)),
 ]);
 const count=24000;
 await db.batch([
  db.prepare(`INSERT INTO export_jobs(id,owner_member_id,created_at,expires_at,filters_json,from_utc,to_utc)
   VALUES('expired','local-owner','2026-10-01','2026-10-02','{}','2026-09-01','2026-10-01'),
     ('live','local-owner','2026-11-01','2026-12-01','{}','2026-10-01','2026-11-01')`),
  db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?)
   INSERT INTO export_job_items(job_id,ordinal,package_no,file_id,case_id,created_at,campaign_id,
     campaign_name,vote_type,source,review_status,review_stage,content_type,file_size,etag)
   SELECT 'expired',n,1,'history-'||n,'case-'||n,'2026-09-30','local','Local','Solo','member',
     'completed','initial','image/png',3,'local-tag' FROM seq`).bind(count),
  db.prepare(`INSERT INTO export_job_items(job_id,ordinal,package_no,file_id,case_id,created_at,
   campaign_id,campaign_name,vote_type,source,review_status,review_stage,content_type,file_size,etag)
   VALUES('live',1,1,'live-proof','case-live','2026-10-30','local','Local','Solo','member',
    'completed','initial','image/png',3,'local-tag')`),
 ]);
 const original=`EXISTS(SELECT 1 FROM export_job_items e JOIN export_jobs j ON j.id=e.job_id
  LEFT JOIN export_packages pkg ON pkg.job_id=e.job_id AND pkg.number=e.package_no
  WHERE e.file_id=f.id AND j.expires_at>? AND pkg.status IS NOT 'completed')`;
 const compare=async(fileId,expected)=>{
  const probe=sql=>db.prepare(`SELECT (${sql}) AS blocked FROM (SELECT ? AS id) f`)
   .bind('2026-11-29',fileId).all();
  const [before,after]=await Promise.all([probe(original),probe(unfinishedExport('?'))]);
  assert.deepEqual(after.results,before.results);
  assert.equal(after.results[0].blocked,expected);
  assert.ok(after.meta.rows_read<30 && after.meta.rows_read*10<before.meta.rows_read);
  assert.equal(after.meta.rows_written,0);
  return {before:before.meta.rows_read,after:after.meta.rows_read};
 };
 const expired=await compare('history-1',0);
 const pending=await compare('live-proof',1); // Missing package cannot release a live export.
 await db.prepare("INSERT INTO export_packages(job_id,number,image_count,total_bytes,status) VALUES('live',1,1,3,'failed')").run();
 await compare('live-proof',1);
 await db.prepare("UPDATE export_packages SET status='completed' WHERE job_id='live' AND number=1").run();
 const complete=await compare('live-proof',0);
 console.log('LOCAL_NATIVE_CLEANUP_EXPORT_GUARD '+JSON.stringify({expired_items:count,expired,pending,complete}));
});

test('single cleanup keeps one Operation, all guards and durable receipt; replay never repeats DELETE',async t=>{
 const f=await fixture(t),c=f.cases[0],before=f.sqlite.prepare('SELECT COUNT(*) n FROM prelaunch_reset_operations').get().n;
 const r=await f.call(c,'clean');assert.equal(r.status,200,await r.clone().text());assert.equal((await r.json()).data.state,'deleted');
 assert.equal(f.deleteCalls(),1);assert.equal(f.gets(),0);assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM prelaunch_reset_operations').get().n-before,1);
 assert.equal((await f.call(c,'clean')).status,200);assert.equal(f.deleteCalls(),1);
 assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM storage_audit WHERE action='manual_cleanup_deleted'").get().n,1);
 assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM auth_atomic_guards').get().n,0);
});
test('single cleanup refuses source changes and global unresolved R2 before DELETE',async t=>{
 const f=await fixture(t),c=f.cases[0];c.input.backup_version++;
 assert.equal((await f.call(c,'clean')).status,409);assert.equal(f.deleteCalls(),0);c.input.backup_version--;
 f.sqlite.prepare("INSERT INTO prelaunch_reset_operations VALUES(?,1,'unknown',1,1,?,NULL)").run(randomUUID(),new Date().toISOString());
 assert.equal((await f.call(c,'clean')).status,400);assert.equal(f.deleteCalls(),0);
});
test('seven legacy operations stay intact while only the exact isolated export can be cleaned',async t=>{
 const f=await fixture(t,{count:2,isolatedFrom:1}),[legacy,isolated]=f.cases;
 assert.match(legacy.file.object_key,/^proofs\/final\/g1\//);
 assert.match(isolated.file.object_key,/^proofs\/final\/isolated\/g1\//);
 const add=f.sqlite.prepare('INSERT INTO prelaunch_reset_operations(id,epoch,state,pending_r2,r2_writes,started_at) VALUES(?,1,?,1,1,?)');
 for(let n=0;n<7;n++)add.run(randomUUID(),n<4?'active':'unknown',ago(19+n));
 const history=()=>f.sqlite.prepare("SELECT * FROM prelaunch_reset_operations WHERE isolated_r2_key IS NULL AND pending_r2>0 ORDER BY id").all();
 const before=history();
 assert.equal(before.length,7);
 await f.write('UPDATE cases SET status_updated_at=? WHERE id=?',ago(1),isolated.row.id);
 for(const c of [legacy,isolated])await f.write('INSERT INTO export_completed_files VALUES(?,?,?,?,?,?,?,?)',
  c.file.id,c.file.etag,c.file.size,c.file.content_type,randomUUID(),1,f.admin.memberId,ago(1));
 const list=await f.fetch('/api/admin/storage/manual?allow_early_export=1','GET',undefined,f.admin.headers);
 assert.equal(list.status,200,await list.clone().text());
 assert.deepEqual((await list.json()).data.items.filter(x=>x.eligible).map(x=>x.file_id),[isolated.file.id]);
 assert.equal((await f.call({...legacy,input:{...legacy.input,backup_version:null}},'clean')).status,400);
 assert.equal(f.deleteCalls(),0);
 const current=()=>f.sqlite.prepare("SELECT pending_r2,state FROM prelaunch_reset_operations WHERE isolated_r2_key=? AND r2_writes=1 ORDER BY pending_r2 DESC,started_at DESC").get(isolated.file.object_key);
 assert.deepEqual({...current()},{pending_r2:0,state:'completed'}); // Original native PUT.
 const remove=f.bucket.delete;
 let atDispatch;
 f.bucket.delete=async key=>{atDispatch={...current()};await remove(key);};
 const input={...isolated,input:{...isolated.input,backup_version:null,allow_early_export:true}};
 const result=await f.call(input,'clean');
 assert.equal(result.status,200,await result.clone().text());
 assert.equal((await result.json()).data.state,'deleted');
 assert.deepEqual(atDispatch,{pending_r2:1,state:'active'});
 assert.deepEqual(history(),before);
 assert.ok(await f.bucket.head(legacy.file.object_key));
 assert.equal((await f.call(input,'clean')).status,200);
 assert.equal(f.deleteCalls(),1);
 assert.equal(f.driveCalls(),0);
});
test('a pending same-key or multiple-key native operation stops isolated cleanup',async t=>{
 const f=await fixture(t,{count:2,isolatedFrom:0}),[target,other]=f.cases;
 const insert=f.sqlite.prepare("INSERT INTO prelaunch_reset_operations(id,epoch,state,pending_r2,r2_writes,started_at,isolated_r2_key) VALUES(?,1,'unknown',1,1,?,?)");
 const list=async()=>{
  const r=await f.fetch('/api/admin/storage/manual','GET',undefined,f.admin.headers);
  assert.equal(r.status,200,await r.clone().text());
  return (await r.json()).data.items.find(x=>x.file_id===target.file.id);
 };
 insert.run(randomUUID(),ago(2),other.file.object_key);
 assert.equal((await list()).eligible,true);
 assert.equal((await f.call(target,'verify')).status,200);
 insert.run(randomUUID(),ago(2),target.file.object_key);
 assert.equal((await list()).eligible,false);
 assert.equal((await f.call(target,'delete')).status,400);
 const sandbox=await f.fetch('/api/admin/storage/manual','GET',undefined,f.admin.headers);
 assert.equal((await sandbox.json()).data.items.find(x=>x.file_id===other.file.id).eligible,false);
 // An ambiguous array DELETE must durably cover all keys before provider I/O.
 const io=f.bucket.delete;
 let scope;
 f.bucket.delete=async()=>{
  scope=f.sqlite.prepare("SELECT isolated_r2_key,pending_r2 FROM prelaunch_reset_operations WHERE isolated_r2_key='*'").get();
  throw Error('simulated provider timeout');
 };
 const request=new Request(origin+'/api/local-isolated-sweep',{method:'POST'});
 await assert.rejects(fencedRequest(f.env,request,env=>env.PROOFS_BUCKET.delete([target.file.object_key,other.file.object_key])));
 assert.deepEqual({...scope},{isolated_r2_key:'*',pending_r2:1});
 f.bucket.delete=io;
 assert.equal(f.sqlite.prepare("SELECT state FROM prelaunch_reset_operations WHERE isolated_r2_key='*'").get().state,'unknown');
 assert.equal(f.deleteCalls(),0);
});
test('isolated cleanup needs the committed PUT version and refuses a changed R2 version',async t=>{
 const f=await fixture(t,{count:2,isolatedFrom:0}),[missing,changed]=f.cases;
 await f.write('UPDATE storage_reservations SET object_version=NULL WHERE object_key=?',missing.file.object_key);
 const blocked=await f.call(missing,'clean');
 assert.equal(blocked.status,409);
 assert.equal((await blocked.json()).error.code,'MANUAL_CLEANUP_ISOLATION_RECEIPT_REQUIRED');
 const rawHead=f.bucket.head;
 f.bucket.head=async key=>({...await rawHead(key),version:randomUUID()});
 const mismatch=await f.call(changed,'clean');
 assert.equal(mismatch.status,409);
 assert.equal((await mismatch.json()).error.code,'MANUAL_CLEANUP_R2_MISMATCH');
 assert.equal(f.deleteCalls(),0);
 assert.equal(f.driveCalls(),0);
});
test('isolated keys are not minted without the migration and cannot be written without the Fence',async t=>{
 const old=await fixture(t,{isolatedFrom:0,scopeSchema:false}),[legacy]=old.cases;
 assert.match(legacy.file.object_key,/^proofs\/final\/g1\//);
 const key=legacy.file.object_key.replace('/final/','/final/isolated/');
 const request=new Request(origin+'/api/local-unfenced-write',{method:'POST'});
 await assert.rejects(fencedRequest({...old.env,PRELAUNCH_RESET_FENCE_ENABLED:'false'},request,
  env=>env.PROOFS_BUCKET.delete([legacy.file.object_key,key])),error=>error.code==='RESET_SCOPE_REQUIRED');
 assert.equal(old.deleteCalls(),0);
});
test('batch prepare replay keeps its original Intent and exact key across flag changes',async t=>{
 const f=await fixture(t,{isolatedFrom:0});
 const files=[{name:'fixture.png',type:'image/png',size:1024,algorithm:'sha256',sha256:'a'.repeat(64)}];
 const read=async res=>{assert.equal(res.status,200,await res.clone().text());return (await res.json()).data;};
 const authorize=()=>f.fetch('/api/uploads/batch/authorize','POST',{
  turnstile_token:'synthetic',campaign_id:'MANUAL',completion_mode:'direct',files},f.member.headers);
 const prepare=ticket=>f.fetch('/api/uploads/prepare','POST',{
  batch_ticket:ticket,campaign_id:'MANUAL',storage_version:2,completion_mode:'direct',files},f.member.headers);
 for(const status of ['true','false']){
  f.env.R2_ISOLATED_PROOF_KEYS_ENABLED=status;
  const {tickets:[ticket]}=await read(await authorize()),first=await read(await prepare(ticket));
  assert.equal(first.uploads[0].key.includes('/isolated/'),status==='true');
  f.env.R2_ISOLATED_PROOF_KEYS_ENABLED=status==='true'?'false':'true';
  const replay=await read(await prepare(ticket));
  assert.equal(replay.session_id,first.session_id);
  assert.equal(replay.uploads[0].key,first.uploads[0].key);
  assert.equal(f.sqlite.prepare('SELECT count(*) n FROM prelaunch_reset_issuance WHERE session_id=?').get(first.session_id).n,1);
 }
});
async function reviewedLegacyFixture(t,createdTimes){
 const rolloutTime=Date.parse('2026-11-25T12:00:00.000Z');
 if(Date.now()<rolloutTime)t.mock.timers.enable({apis:['Date'],now:rolloutTime});
 const count=createdTimes.length,f=await fixture(t,{count,isolatedFrom:count,createdTimes});
 f.env.R2_ISOLATED_PROOF_KEYS_ENABLED='true';
 const insert=f.sqlite.prepare("INSERT INTO prelaunch_reset_operations(id,epoch,state,pending_r2,r2_writes,started_at) VALUES(?,1,?,1,1,'2026-11-06T18:38:36.141Z')");
 const ids=Array.from({length:7},()=>randomUUID());
 ids.forEach((id,n)=>insert.run(id,n<4?'active':'unknown'));
 f.env.R2_MANUAL_CLEANUP_REVIEWED_LEGACY_OPERATIONS=JSON.stringify(ids);
 const history=()=>f.sqlite.prepare("SELECT * FROM prelaunch_reset_operations WHERE pending_r2>0 ORDER BY id").all();
 const list=async(extra='')=>{
  const r=await f.fetch('/api/admin/storage/manual?eligible=yes'+extra,'GET',undefined,f.admin.headers);
  assert.equal(r.status,200,await r.clone().text());
  return(await r.json()).data;
 };
 return{...f,insert,ids,history,list};
}
test('pre-November 25 cleanup uses confirmed backups without the relay and preserves cases, points and leaderboards',async t=>{
 const f=await reviewedLegacyFixture(t,['2026-11-24T15:59:59.999Z','2026-11-24T16:00:00.000Z',
  '2026-10-25T10:00:00.000Z','2026-10-25T10:00:00.000Z','2026-10-25T10:00:00.000Z']),[target,cutoff,download,missing,unarchived]=f.cases;
 const recentClose=new Date(Date.now()-3600000).toISOString();
 for(const item of f.cases)await f.write('UPDATE cases SET status_updated_at=? WHERE id=?',recentClose,item.row.id);
 delete f.env.DRIVE_COLD_RELAY_URL;
 delete f.env.DRIVE_BACKUP_RELAY_SECRET;
 await f.write('UPDATE storage_reservations SET object_version=NULL WHERE object_key=?',missing.file.object_key);
 await f.write("UPDATE proof_backups SET source_etag='different-version' WHERE file_id=?",unarchived.file.id);
 await f.write('INSERT INTO export_completed_files VALUES(?,?,?,?,?,?,?,?)',download.file.id,download.file.etag,download.file.size,download.file.content_type,randomUUID(),1,f.admin.memberId,ago(1));
 const defaultList=await f.list();
 assert.equal(defaultList.eligible_count,2);
 assert.deepEqual(new Set(defaultList.items.map(x=>x.file_id)),new Set([target.file.id,download.file.id]));
 assert.ok(defaultList.items.every(x=>x.reason.includes('免等結案滿 7 天')));
 const withEarly=await f.list('&allow_early_export=1');
 assert.equal(withEarly.eligible_count,2);
 assert.deepEqual(new Set(withEarly.items.map(x=>x.file_id)),new Set([target.file.id,download.file.id]));
 assert.match(defaultList.items.find(x=>x.file_id===target.file.id).reason,/既有的 Drive 備份確認紀錄/);
 const targetBackup=f.sqlite.prepare('SELECT id,drive_file_id FROM proof_backups WHERE file_id=?').get(target.file.id);
 await f.write("INSERT INTO drive_backup_presence VALUES(?,?,'trashed',?)",targetBackup.id,targetBackup.drive_file_id,Math.floor(Date.now()/1000));
 assert.deepEqual((await f.list()).items.map(x=>x.file_id),[download.file.id]);
 assert.equal((await f.call(target,'clean')).status,400);
 await f.write("UPDATE drive_backup_presence SET state='available' WHERE backup_id=?",targetBackup.id);
 assert.equal((await f.call(cutoff,'clean')).status,409);
 assert.equal((await f.call(missing,'clean')).status,400);
 assert.equal((await f.call(unarchived,'clean')).status,409);
 assert.equal((await f.call({...unarchived,input:{...unarchived.input,backup_version:null,without_archive:true}},'clean')).status,409);
 assert.equal(f.deleteCalls(),0);
 const tables=['cases','case_files','members','point_transactions','leaderboards','proof_backups'];
 const snapshot=()=>tables.map(name=>f.sqlite.prepare('SELECT * FROM '+name+' ORDER BY rowid').all());
 const board=async()=>(await publicLeaderboardData(f.db,'system-history')).leaderboards[0].rankings;
 const before=snapshot(),beforeBoard=await board(),history=f.history();
 assert.equal(before[3].length,5);
 assert.equal(beforeBoard.find(x=>x.member_id===f.member.memberId).points,15);
 const result=await f.call(target,'clean');
 assert.equal(result.status,200,await result.clone().text());
 assert.equal((await result.json()).data.state,'deleted');
 assert.deepEqual(snapshot(),before);
 assert.deepEqual(await board(),beforeBoard);
 assert.deepEqual(f.history(),history);
 assert.equal(f.deleteCalls(),1);
 assert.equal(f.driveCalls(),0);
 const receipt=f.sqlite.prepare("SELECT detail FROM storage_audit WHERE action='manual_cleanup_deleted'").get();
 assert.equal(JSON.parse(receipt.detail).legacy_retention_exempt,true);
 assert.equal(JSON.parse(receipt.detail).drive_verification,'backup_record');
 const evidence=JSON.parse(f.sqlite.prepare('SELECT verification_context FROM cold_proofs WHERE file_id=?').get(target.file.id).verification_context);
 assert.equal(evidence.receipt,null);
 assert.ok(evidence.drive_backup_record);
 const exported=await f.call({...download,input:{...download.input,backup_version:null}},'clean');
 assert.equal(exported.status,200,await exported.clone().text());
 assert.equal((await exported.json()).data.state,'deleted');
 assert.equal(f.deleteCalls(),2);
 assert.equal(f.driveCalls(),0);
 assert.deepEqual(snapshot(),before);
 assert.deepEqual(await board(),beforeBoard);
 assert.deepEqual(f.history(),history);
});
test('a future or unreviewed R2 operation still blocks a verified legacy image before DELETE',async t=>{
 const f=await reviewedLegacyFixture(t,['2026-10-29T00:00:00.000Z']),[target]=f.cases;
 assert.equal((await f.call(target,'verify')).status,200);
 f.insert.run(randomUUID(),'unknown');
 assert.equal((await f.call(target,'delete')).status,400);
 assert.equal(f.deleteCalls(),0);
 assert.ok(await f.bucket.head(target.file.object_key));
});
test('one pinned legacy DELETE can be quarantined while a different exact proof remains cleanable',async t=>{
 const f=await reviewedLegacyFixture(t,['2026-11-07T01:00:00.000Z','2026-11-07T02:00:00.000Z']);
 const [held,other]=f.cases,deleteObject=f.bucket.delete;
 f.bucket.delete=async()=>{throw Error('synthetic failure before R2 receives delete');};
 let response;
 try{
  response=await f.call(held,'clean');
 }finally{f.bucket.delete=deleteObject;}
 assert.equal(response.status,200,await response.clone().text());
 assert.equal((await response.json()).data.state,'unknown');
 const pin=()=>f.sqlite.prepare('SELECT * FROM cold_proofs WHERE file_id=?').get(held.file.id);
 const originalPin=pin(),opId=originalPin.lease_token;
 assert.equal(originalPin.state,'deleting');
 // Also model a request lost before its catch handler could mark it unknown.
 f.sqlite.prepare("UPDATE prelaunch_reset_operations SET state='active' WHERE id=?").run(opId);
 const originalOperations=f.history();
 const dispatch=()=>f.sqlite.prepare("SELECT * FROM storage_audit WHERE id=?").get('manual-cleanup:dispatch:'+held.file.id);
 const originalDispatch=dispatch();
 assert.equal((await f.list()).eligible_count,0);
 f.env.R2_MANUAL_CLEANUP_LEGACY_QUARANTINE=JSON.stringify([opId,other.file.id]);
 assert.equal((await f.list()).eligible_count,0);
 assert.notEqual((await f.call(other,'clean')).status,200);
 f.env.R2_MANUAL_CLEANUP_LEGACY_QUARANTINE=JSON.stringify([opId,held.file.id]);
 assert.deepEqual((await f.list()).items.map(item=>item.file_id),[other.file.id]);
 assert.equal((await f.call(held,'clean')).status,409);
 assert.equal(f.deleteCalls(),0);
 const unrelated=randomUUID();
 f.insert.run(unrelated,'unknown');
 assert.equal((await f.list()).eligible_count,0);
 assert.notEqual((await f.call(other,'clean')).status,200);
 assert.equal(f.deleteCalls(),0);
 f.sqlite.prepare("UPDATE prelaunch_reset_operations SET state='completed',pending_r2=0 WHERE id=?").run(unrelated);
 response=await f.call(other,'clean');
 assert.equal(response.status,200,await response.clone().text());
 assert.equal((await response.json()).data.state,'deleted');
 assert.equal(f.deleteCalls(),1);
 assert.deepEqual(f.history(),originalOperations);
 assert.deepEqual(pin(),originalPin);
 assert.deepEqual(dispatch(),originalDispatch);
 assert.ok(await f.bucket.head(held.file.object_key));
});
test('manual cleanup refuses a malformed closing date before accessing R2 or Drive',async t=>{
 const f=await fixture(t),c=f.cases[0];
 await f.write('UPDATE cases SET status_updated_at=? WHERE id=?','invalid-close-date',c.row.id);
 const list=await f.fetch('/api/admin/storage/manual','GET',undefined,f.admin.headers);
 assert.equal((await list.json()).data.items[0].eligible,false);
 const rawHead=f.bucket.head;let heads=0;
 f.bucket.head=async key=>{heads++;return rawHead(key);};
 assert.equal((await f.call(c,'clean')).status,409);
 assert.equal(heads,0);assert.equal(f.driveCalls(),0);assert.equal(f.deleteCalls(),0);
});
test('single cleanup ACK loss after DELETE retains unknown and never auto re-dispatches',async t=>{
 const f=await fixture(t),c=f.cases[0],raw=f.bucket.delete;
 f.bucket.delete=async(...a)=>{await raw(...a);throw Error('lost synthetic ACK');};
 const r=await f.call(c,'clean');assert.equal((await r.json()).data.state,'unknown');assert.equal(f.deleteCalls(),1);
 assert.equal((await f.call(c,'clean')).status,409);assert.equal(f.deleteCalls(),1);
 assert.equal(f.sqlite.prepare("SELECT state FROM cold_proofs WHERE file_id=?").get(c.file.id).state,'deleting');
});
async function fixture(t,{manualSchema=true,count=1,closed=true,isolatedFrom=null,scopeSchema=true,createdTimes=null}={}){
 const f=await embeddedCaseRuntime();t.after(()=>f.close());const admin=await f.identity('super_admin'),other=await f.identity('admin'),member=await f.identity();
 // This older embedded bucket lacks provider versions; model that required
 // native field in this fixture, rather than relaxing the Runtime guard.
 const nativePut=f.bucket.put;f.bucket.put=async(...args)=>{const o=await nativePut(...args);if(o)o.version=randomUUID();return o;};
 f.sqlite.exec(fs.readFileSync('migrations-storage-policy/0001_observe_capacity.sql','utf8'));f.sqlite.exec("UPDATE storage_capacity SET upload_policy='observe'");
 f.sqlite.prepare("UPDATE submission_settings SET submissions_enabled=1").run();
 const now=new Date().toISOString();f.sqlite.prepare("INSERT INTO campaigns(campaign_id,name,category,start_at,end_at,campaign_timezone,vote_start_date,vote_end_date,points_per_proof,status,created_at,updated_at) VALUES('MANUAL','Synthetic','團體','2000-01-01','2100-01-01','Asia/Taipei','2000-01-01','2099-12-31',3,'active',?,?)").run(now,now);
 installResetExtensionLocal(f.sqlite,fs.readFileSync('migrations-reset-v1/0001_reset_fence.sql','utf8'));f.sqlite.exec("UPDATE prelaunch_reset_control SET epoch=1,mode='open'");
 if(isolatedFrom!==null&&scopeSchema)f.sqlite.exec(fs.readFileSync('migrations-manual-cleanup/0002_isolated_r2_scope.sql','utf8'));
 Object.assign(f.env,{PRELAUNCH_RESET_FENCE_ENABLED:'true',STORAGE_CAPACITY_ENFORCEMENT:'disabled',R2_MANUAL_CLEANUP_ENABLED:'true',R2_EXCLUSIVE_WRITER_CONFIRMED:'true',DRIVE_BACKUP_RELAY_SECRET:'a'.repeat(64),DRIVE_COLD_RELAY_URL:'https://script.google.com'+'/macros/s/localtest/exec'});
 for(const a of[admin,other,member]){const session=await memberSession(new Request(origin,{headers:a.headers}),f.env);a.headers['X-CSRF-Token']=await csrfToken(session,{...f.env,PRELAUNCH_RESET_CONTEXT:{epoch:1}});}
 const write=(sql,...args)=>fencedRequest(f.env,new Request(origin+'/api/local-fixture',{method:'POST'}),async env=>{await env.DB.prepare(sql).bind(...args).run();return Response.json({ok:true});});
 let driveCalls=0,deleteCalls=0,gets=0,driveFailure=false,wrongSha=false,wrongBinding=false;
 globalThis.fetch=async(url,init)=>{
  if(String(url).includes('/turnstile/'))return Response.json({success:true});
  assert.equal(String(url),f.env.DRIVE_COLD_RELAY_URL);driveCalls++;if(driveFailure)return new Response('',{status:503});
  const r=JSON.parse(init.body),b=await f.db.prepare('SELECT source_object_key FROM proof_backups WHERE drive_file_id=?').bind(r.file_id).first(),row=await coldContext(f.db,b.source_object_key);
  const payload={file_id:r.file_id,sha256:wrongSha?'0'.repeat(64):r.expected_sha256,size:row.size,mime:row.content_type,name:row.case_id+'.png',folder_id:row.drive_folder_id,campaign_folder_id:row.campaign_folder_id,root_folder_id:row.root_folder_id,case_id:wrongBinding?'other':row.case_id,proof_id:row.file_id,campaign_key_hash:await shaBytes(new TextEncoder().encode(row.campaign_key)),date_key_hash:await shaBytes(new TextEncoder().encode(row.date_key))};
  const result={nonce:r.nonce,timestamp:Math.floor(Date.now()/1000),payload:JSON.stringify(payload)};result.signature=await storageSignature(f.env.DRIVE_BACKUP_RELAY_SECRET,JSON.stringify(['VoteProof/archive-verified-result',result.nonce,result.timestamp,result.payload]));return Response.json(result);
 };
 const cases=[];
 for(let n=0;n<count;n++){
  if(n===isolatedFrom)f.env.R2_ISOLATED_PROOF_KEYS_ENABLED='true';
  const {prepare}=f.db;
  // Seed the old timestamp on INSERT. Keep the production immutability
  // trigger and the actual grant clock active in this historical fixture.
  if(createdTimes)f.db.prepare=sql=>{
   const s=prepare(sql);
   if(!sql.startsWith('INSERT INTO case_files(id,case_id,object_key,content_type,size,etag,created_at,upload_intent_id)'))return s;
   return {...s,bind(...args){args[6]=createdTimes[n];return s.bind(...args);}};
  };
  let data;
  try{
   const u=await f.upload('MANUAL',member),r=await f.fetch('/api/cases/direct','POST',{campaign_id:'MANUAL',vote_date:new Date().toISOString().slice(0,10),upload_session:u.ref},{...member.headers,'Idempotency-Key':randomUUID()});
   assert.equal(r.status,201,await r.clone().text());data=(await r.json()).data;
  }finally{f.db.prepare=prepare;}
  const row=await f.db.prepare('SELECT * FROM cases WHERE case_id=?').bind(data.case_id).first(),file=await f.db.prepare('SELECT * FROM case_files WHERE case_id=?').bind(row.id).first();
  if(closed){for(const[action,v]of[['approve',0],['complete',1]]){const rr=await f.fetch('/api/admin/cases/'+data.case_id+'/review','POST',{action,expected_version:v},admin.headers);assert.equal(rr.status,200,await rr.clone().text());}
  await write('UPDATE cases SET reviewed_at=?,status_updated_at=? WHERE id=?',ago(8),ago(8),row.id);}
  await write('INSERT INTO drive_backup_folders VALUES(?,?,?,?,?,?)','root','campaign:'+file.id,'campaign_'+file.id,'root','test',1);
  await write('INSERT INTO drive_backup_folders VALUES(?,?,?,?,?,?)','root','date:'+file.id,'day_'+file.id,'campaign_'+file.id,'test',1);
  await write("UPDATE proof_backups SET status='confirmed',root_folder_id='root',drive_file_id=?,drive_folder_id=?,lease_until=NULL,completed_at=1 WHERE file_id=?",'drive_'+file.id,'day_'+file.id,file.id);
  cases.push({data,row,file,input:{file_id:file.id,case_version:closed?2:0,backup_version:0,attempt_id:randomUUID()}});
 }
 if(manualSchema)f.sqlite.exec(fs.readFileSync('migrations-manual-cleanup/0001_manual_guards.sql','utf8'));
 const rawDelete=f.bucket.delete,rawGet=f.bucket.get;f.bucket.delete=async(...args)=>{deleteCalls++;return rawDelete(...args);};f.bucket.get=async(...args)=>{gets++;return rawGet(...args);};
 const call=(item,action,actor=admin)=>f.fetch('/api/admin/storage/manual/'+item.file.id+'/'+action,action==='status'?'GET':'POST',action==='status'?undefined:item.input,actor.headers);
 return{...f,write,admin,other,member,cases,call,driveCalls:()=>driveCalls,deleteCalls:()=>deleteCalls,gets:()=>gets,setDrive:o=>{driveFailure=!!o.failure;wrongSha=!!o.sha;wrongBinding=!!o.binding;}};
}
test('manual cleanup verifies signed Drive identity/checksum; preserves Case, points, member and SHA; never cold-reads',async t=>{
 const f=await fixture(t,{createdTimes:['2026-11-24T16:00:00.000Z']}),c=f.cases[0],before=f.sqlite.prepare('SELECT * FROM point_transactions').all(),members=f.sqlite.prepare('SELECT * FROM members').all();
 const list=await f.fetch('/api/admin/storage/manual','GET',undefined,f.admin.headers);assert.equal(list.status,200);assert.equal((await list.json()).data.items[0].eligible,true);
 const v=await f.call(c,'verify');assert.equal(v.status,200,await v.clone().text());assert.equal((await v.json()).data.state,'verified');
 const d=await f.call(c,'delete');assert.equal(d.status,200,await d.clone().text());assert.equal((await d.json()).data.state,'deleted');assert.equal(f.deleteCalls(),1);assert.equal(f.driveCalls(),1);assert.equal(f.gets(),0);
 for(const filter of ['', '?eligible=no', '?status=completed']) {
  const filtered=await f.fetch('/api/admin/storage/manual'+filter,'GET',undefined,f.admin.headers);
  assert.equal(filtered.status,200,await filtered.clone().text());
  const remaining=(await filtered.json()).data;
  assert.deepEqual(remaining.items,[]);assert.equal(remaining.total,0);assert.equal(remaining.next_cursor,null);
 }
 assert.deepEqual(f.sqlite.prepare('SELECT * FROM point_transactions').all(),before);assert.deepEqual(f.sqlite.prepare('SELECT * FROM members').all(),members);assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM cases').first()).n,1);
 assert.match((await f.db.prepare('SELECT sha256 FROM cold_proofs').first()).sha256,/^[a-f0-9]{64}$/);assert.equal((await f.db.prepare('SELECT used_bytes FROM storage_capacity').first()).used_bytes,0);
 const get=await f.fetch('/api/admin/cases/'+c.data.case_id+'/files/'+c.file.id,'GET',undefined,f.admin.headers);assert.equal(get.status,410);assert.equal(f.gets(),0);
 const detail=await f.fetch('/api/me/cases/'+c.data.case_id,'GET',undefined,f.member.headers);assert.equal(detail.status,200);assert.equal((await detail.json()).data.files[0].storage_state,'cold');
 const lookup=await f.fetch('/api/cases/'+c.data.case_id,'GET',undefined,{'X-Case-Query-Key':c.data.query_key});assert.equal(lookup.status,200);assert.equal((await lookup.json()).data.files[0].storage_state,'cold');
 const b=await f.db.prepare('SELECT * FROM proof_backups WHERE file_id=?').bind(c.file.id).first();
 const relay=await f.fetch('/api/internal/drive-backup/'+b.id+'/content','GET',undefined,{Authorization:'Bearer '+f.env.DRIVE_BACKUP_RELAY_SECRET,'X-VoteProof-Reset-Epoch':'1','X-VoteProof-Backup-Lease':randomUUID(),'X-VoteProof-Backup-Attempt':'1'});assert.equal(relay.status,409);assert.equal(f.gets(),0);assert.equal(f.driveCalls(),1);
 assert.equal((await(await f.call(c,'delete')).json()).data.state,'deleted');assert.equal(f.deleteCalls(),1);
});
test('duplicate, rejected and revoked cases qualify immediately with no archive or duplicate review timestamp',async t=>{
 const f=await fixture(t,{count:6,isolatedFrom:2}),statuses=['duplicate','rejected','revoked','completed','approved','pending'];
 for(const [i,c] of f.cases.entries()){
  await f.write('UPDATE cases SET status=?,reviewed_at=?,status_updated_at=?,duplicate_flag=?,duplicate_of_case_id=? WHERE id=?',
   statuses[i],i===0?null:ago(1),ago(0),Number(i===0),i===0?f.cases[4].row.id:null,c.row.id);
  await f.write("UPDATE proof_backups SET status='failed',drive_file_id=NULL WHERE file_id=?",c.file.id);
 }
 const tables=['cases','members','point_transactions','proof_backups','proof_exact_hashes'];
 const snapshot=()=>tables.map(name=>f.sqlite.prepare('SELECT * FROM '+name).all());
 const before=snapshot();
 const list=await f.fetch('/api/admin/storage/manual?eligible=yes','GET',undefined,f.admin.headers);
 assert.equal(list.status,200,await list.clone().text());
 const data=(await list.json()).data;
 assert.equal(data.eligible_count,3);
 assert.deepEqual(data.items.map(row=>row.status).sort(),statuses.slice(0,3).sort());
 assert.ok(data.items.every(row=>row.archive_source==='none'&&row.backup_version===null));
 for(const [i,c] of f.cases.entries()){
  const input={...c.input,backup_version:null,without_archive:true};
  const result=await f.call({...c,input},'clean');
  if(i>=3){assert.equal(result.status,409);continue;}
  assert.equal(result.status,200,await result.clone().text());
  assert.equal((await result.json()).data.state,'deleted');
  assert.equal((await (await f.call(c,'status')).json()).data.message,'圖片已從 R2 清理，無法線上預覽。');
  assert.equal((await f.call({...c,input},'clean')).status,200);
  const preview=await f.fetch('/api/admin/cases/'+c.data.case_id+'/files/'+c.file.id,'GET',undefined,f.admin.headers);
  assert.equal(preview.status,410);assert.equal((await preview.json()).error.code,'PROOF_CLEANED_FROM_R2');
 }
 assert.equal(f.deleteCalls(),3);assert.equal(f.driveCalls(),0);assert.equal(f.gets(),0);
 assert.deepEqual(snapshot(),before);
 const receipts=f.sqlite.prepare("SELECT detail FROM storage_audit WHERE action='manual_cleanup_deleted'").all().map(r=>JSON.parse(r.detail));
 assert.deepEqual(receipts.map(r=>r.case_status).sort(),statuses.slice(0,3).sort());
 assert.ok(receipts.every(r=>r.archive_source==='none'&&r.sha256&&r.r2_version));
});
test('archive-free cleanup preserves legacy receipt and unresolved operation guards',async t=>{
 const f=await reviewedLegacyFixture(t,['2026-10-25T10:00:00.000Z','2026-10-25T10:00:00.000Z']),[ready,missing]=f.cases;
 delete f.env.DRIVE_COLD_RELAY_URL;
 for(const c of f.cases)await f.write("UPDATE cases SET status='revoked' WHERE id=?",c.row.id);
 await f.write('UPDATE storage_reservations SET object_version=NULL WHERE object_key=?',missing.file.object_key);
 const withoutArchive=c=>({...c,input:{...c.input,backup_version:null,without_archive:true}});
 const list=await f.list();
 assert.deepEqual(list.items.map(row=>row.file_id),[ready.file.id]);
 assert.equal((await f.call(withoutArchive(missing),'clean')).status,400);
 assert.equal((await f.call(withoutArchive(ready),'verify')).status,200);
 f.insert.run(randomUUID(),'unknown');
 assert.equal((await f.list()).eligible_count,0);
 assert.equal((await f.call(withoutArchive(ready),'delete')).status,400);
 assert.equal(f.deleteCalls(),0);assert.equal(f.driveCalls(),0);
});
test('archive-free verification cannot be reused after review or with different cleanup options',async t=>{
 const f=await fixture(t,{count:2}),[changed,pinned]=f.cases;
 for(const c of f.cases)await f.write("UPDATE cases SET status='rejected' WHERE id=?",c.row.id);
 const input=c=>({...c.input,backup_version:null,without_archive:true});
 assert.equal((await f.call({...changed,input:{...input(changed),allow_early_export:true}},'verify')).status,400);
 assert.equal((await f.call({...changed,input:input(changed)},'verify')).status,200);
 assert.equal((await f.call(changed,'delete')).status,409);
 await assert.rejects(f.write("UPDATE cases SET status='approved',version=version+1 WHERE id=?",changed.row.id),/ARCHIVED_PROOF_REQUIRES_RESTORE/);
 await f.write('UPDATE cases SET version=version+1 WHERE id=?',changed.row.id);
 assert.equal((await f.call({...changed,input:{...input(changed),case_version:changed.input.case_version+1}},'delete')).status,409);
 await f.write('UPDATE proof_upload_intents SET write_token=? WHERE object_key=?',randomUUID(),pinned.file.object_key);
 assert.notEqual((await f.call({...pinned,input:input(pinned)},'clean')).status,200);
 assert.equal(f.deleteCalls(),0);assert.equal(f.driveCalls(),0);
});
test('manual cleanup accepts a confirmed export and skips its queued Drive backup',async t=>{
 const f=await fixture(t,{count:2}),[c,next]=f.cases;
 const data=async r=>{assert.equal(r.status,200,await r.clone().text());return (await r.json()).data;};
 const candidate=async()=> (await data(await f.fetch('/api/admin/storage/manual','GET',undefined,f.admin.headers))).items.find(row=>row.file_id===c.file.id);
 for(const [i,item] of f.cases.entries())await f.write(
  "UPDATE proof_backups SET status='pending',created_at=?,completed_at=NULL,drive_file_id=NULL,next_attempt_at=1 WHERE file_id=?",i+1,item.file.id);
 const input={...c,input:{...c.input,backup_version:null}};
 assert.equal((await candidate()).eligible,false);
 assert.equal((await f.call(input,'clean')).status,409);
 const post=(path,body)=>f.fetch('/api/admin/image-exports/'+path,'POST',body,f.admin.headers);
 const job=await data(await post('jobs',{job_id:randomUUID(),filters:{campaign_id:'MANUAL',entire_campaign:true,
  statuses:['approved'],vote_types:['團體'],sources:['member']}}));
 assert.equal(job.image_count,2);
 const pkg=`jobs/${job.id}/packages/1`, attempt=randomUUID();
 await data(await post(pkg+'/start',{attempt_id:attempt,expected_attempt_id:null}));
 assert.equal((await candidate()).eligible,false);
 assert.equal((await f.call(input,'clean')).status,409);
 const response=await f.fetch('/api/admin/image-exports/'+pkg+'/attempts/'+attempt+'/files/'+c.file.id,'GET',undefined,f.admin.headers);
 assert.equal(response.status,200);assert.equal((await response.arrayBuffer()).byteLength,c.file.size);
 await data(await post(pkg+'/state',{attempt_id:attempt,status:'completed',confirmed:true}));
 const ready=await candidate();assert.equal(ready.eligible,true);assert.equal(ready.archive_source,'export');assert.equal(ready.backup_version,null);
 await f.write("UPDATE proof_backups SET status='processing',lease_until=2147483647 WHERE file_id=?",c.file.id);
 assert.equal((await candidate()).eligible,false);
 assert.equal((await f.call(input,'clean')).status,409);
 await f.write("UPDATE proof_backups SET status='pending',lease_until=NULL WHERE file_id=?",c.file.id);
 // An active re-download still holds the file until the client releases it.
 const redownload=randomUUID();
 await data(await post(pkg+'/start',{attempt_id:redownload,expected_attempt_id:attempt}));
 assert.equal((await candidate()).eligible,false);
 assert.notEqual((await f.call(input,'clean')).status,200);
 assert.equal(f.deleteCalls(),0);
 await data(await post(pkg+'/state',{attempt_id:redownload,status:'completed',confirmed:true}));
 const removed=await data(await f.call(input,'clean'));
 assert.equal(removed.state,'deleted');assert.match(removed.message,/匯出 ZIP/);
 assert.equal((await data(await f.call(input,'status'))).message,removed.message);
 assert.equal(f.deleteCalls(),1);assert.equal(f.driveCalls(),0);
 const preview=await f.fetch('/api/admin/cases/'+c.data.case_id+'/files/'+c.file.id,'GET',undefined,f.admin.headers);
 assert.equal(preview.status,410);assert.equal((await preview.json()).error.code,'PROOF_ARCHIVED_IN_EXPORT');
 assert.ok(await f.bucket.head(next.file.object_key));
 const receipt=await f.db.prepare("SELECT detail FROM storage_audit WHERE action='manual_cleanup_deleted'").first();
 assert.equal(JSON.parse(receipt.detail).archive_source,'export');
 const claim=await data(await f.fetch('/api/internal/drive-backup/claim','POST',{request_id:randomUUID(),root_folder_id:'root'},
  {Authorization:'Bearer '+f.env.DRIVE_BACKUP_RELAY_SECRET,'X-VoteProof-Reset-Epoch':'1'}));
 assert.equal(claim.state,'claimed');assert.equal(claim.job.proof_id,next.file.id);
 assert.equal((await f.db.prepare('SELECT status FROM proof_backups WHERE file_id=?').bind(c.file.id).first()).status,'pending');
});
test('manual cleanup rejects export evidence for a different image version',async t=>{
 const f=await fixture(t),c=f.cases[0];
 await f.write("UPDATE proof_backups SET status='pending',completed_at=NULL WHERE file_id=?",c.file.id);
 await f.write('INSERT INTO export_completed_files VALUES(?,?,?,?,?,?,?,?)',c.file.id,'different-version',c.file.size,
  c.file.content_type,randomUUID(),1,f.admin.memberId,new Date().toISOString());
 const list=await f.fetch('/api/admin/storage/manual','GET',undefined,f.admin.headers);
 assert.equal((await list.json()).data.items[0].eligible,false);
 assert.equal((await f.call({...c,input:{...c.input,backup_version:null}},'clean')).status,409);
 assert.equal(f.driveCalls(),0);assert.equal(f.deleteCalls(),0);
});
test('opt-in early cleanup requires an exact confirmed export and still protects unresolved R2 writes',async t=>{
 const f=await fixture(t,{count:2,createdTimes:Array(2).fill('2026-11-24T16:00:00.000Z')}),[exported,driveOnly]=f.cases;
 for(const c of f.cases)await f.write('UPDATE cases SET status_updated_at=? WHERE id=?',ago(1),c.row.id);
 const regular={...exported,input:{...exported.input,backup_version:null}};
 const early={...regular,input:{...regular.input,allow_early_export:true}};
 const path='/api/admin/storage/manual';
 const list=async opt=>{
  const r=await f.fetch(path+(opt?'?allow_early_export=1':''),'GET',undefined,f.admin.headers);
  assert.equal(r.status,200);return (await r.json()).data;
 };
 assert.equal((await list(true)).eligible_count,0);
 assert.equal((await f.call(early,'verify')).status,409);
 await f.write('INSERT INTO export_completed_files VALUES(?,?,?,?,?,?,?,?)',exported.file.id,'old-etag',exported.file.size,
  exported.file.content_type,randomUUID(),1,f.admin.memberId,ago(1));
 assert.equal((await list(true)).eligible_count,0);
 assert.equal((await f.call(early,'verify')).status,409);
 await f.write('INSERT INTO export_completed_files VALUES(?,?,?,?,?,?,?,?)',exported.file.id,exported.file.etag,exported.file.size,
  exported.file.content_type,randomUUID(),1,f.admin.memberId,ago(1));
 assert.equal((await list(false)).eligible_count,0);
 const earlyList=await list(true);
 assert.equal(earlyList.eligible_count,1);
 assert.equal(earlyList.items.find(r=>r.eligible).file_id,exported.file.id);
 assert.match(earlyList.items.find(r=>r.eligible).reason,/結案未滿 7 天/);
 assert.equal((await f.call(regular,'verify')).status,409);
 assert.equal((await f.call({...driveOnly,input:{...driveOnly.input,allow_early_export:true}},'verify')).status,409);
 assert.equal((await f.call({...early,input:{...early.input,allow_early_export:'1'}},'verify')).status,400);
 await f.write("UPDATE cases SET status='approved' WHERE id=?",exported.row.id);
 assert.equal((await list(true)).eligible_count,0);
 assert.equal((await f.call(early,'verify')).status,409);
 await f.write("UPDATE cases SET status='completed' WHERE id=?",exported.row.id);
 for(const badDate of ['invalid-close-date',ago(-1)]){
  await f.write('UPDATE cases SET status_updated_at=? WHERE id=?',badDate,exported.row.id);
  assert.equal((await list(true)).eligible_count,0);
  assert.equal((await f.call(early,'verify')).status,409);
 }
 await f.write('UPDATE cases SET status_updated_at=? WHERE id=?',ago(1),exported.row.id);
 const uncertain=randomUUID();
 f.sqlite.prepare("INSERT INTO prelaunch_reset_operations VALUES(?,1,'unknown',1,1,?,NULL)").run(uncertain,ago(2));
 assert.equal((await list(true)).eligible_count,0);
 assert.notEqual((await f.call(early,'verify')).status,200);
 assert.equal(f.deleteCalls(),0);
 // Remove only the injected local fixture fault before testing the success path.
 f.sqlite.prepare('DELETE FROM prelaunch_reset_operations WHERE id=?').run(uncertain);
 assert.equal((await f.call(early,'verify')).status,200);
 assert.equal((await f.call(regular,'delete')).status,409);
 assert.equal(f.deleteCalls(),0);
 const deleted=await f.call(early,'delete');
 assert.equal(deleted.status,200);
 assert.equal((await deleted.json()).data.state,'deleted');
 assert.equal(f.deleteCalls(),1);assert.equal(f.driveCalls(),0);
 const receipt=await f.db.prepare("SELECT detail FROM storage_audit WHERE action='manual_cleanup_deleted'").first();
 assert.equal(JSON.parse(receipt.detail).allow_early_export,true);
});
for(const variant of['missing','sha','binding'])test('Drive '+variant+' blocks manual DELETE and releases only its known pre-dispatch verification',async t=>{
 const f=await fixture(t),c=f.cases[0];f.setDrive({failure:variant==='missing',sha:variant==='sha',binding:variant==='binding'});assert.notEqual((await f.call(c,'verify')).status,200);assert.equal(f.deleteCalls(),0);assert.ok(await f.bucket.head(c.file.object_key));
 assert.equal(f.driveCalls(),1);
});
for(const variant of['pending_case','reservation','pin','unknown_r2','pending_r2','export','inventory','anomaly'])test('manual cleanup refuses '+variant+' without altering the conflict',async t=>{
 const f=await fixture(t),c=f.cases[0];
 if(variant==='pending_case')await f.write("UPDATE cases SET status='pending' WHERE id=?",c.row.id);
 if(variant==='reservation')await f.write("INSERT INTO storage_reservations(id,object_key,bytes,state,created_at) VALUES(?,?,3,'reserved',1)",randomUUID(),c.file.object_key);
 if(variant==='pin')await f.write('UPDATE proof_upload_intents SET write_token=? WHERE object_key=?',randomUUID(),c.file.object_key);
 if(['unknown_r2','pending_r2'].includes(variant))f.sqlite.prepare("INSERT INTO prelaunch_reset_operations(id,epoch,state,started_at,r2_writes,pending_r2) VALUES(?,1,'unknown',?,1,?)").run(randomUUID(),new Date().toISOString(),Number(variant==='pending_r2'));
 if(variant==='export'){
  const job=randomUUID();await f.write("INSERT INTO export_jobs(id,owner_member_id,created_at,expires_at,filters_json,from_utc,to_utc) VALUES(?,?,?,'2100-01-01','{}','2000-01-01','2100-01-01')",job,f.admin.memberId,new Date().toISOString());
  await f.write(`INSERT INTO export_job_items(job_id,ordinal,package_no,file_id,case_id,created_at,campaign_id,campaign_name,vote_type,source,review_status,review_stage,content_type,file_size,etag)
   SELECT ?,1,1,f.id,c.case_id,c.created_at,c.campaign_id,'Synthetic',c.vote_type,c.source,c.status,c.review_stage,f.content_type,f.size,f.etag FROM case_files f JOIN cases c ON c.id=f.case_id WHERE f.id=?`,job,c.file.id);
 }
 if(variant==='inventory')await f.write("UPDATE storage_capacity SET inventory_id='active' WHERE id=1");
 if(variant==='anomaly')await f.write("UPDATE storage_capacity SET anomaly='UNEXPLAINED' WHERE id=1");
 assert.notEqual((await f.call(c,'verify')).status,200);assert.equal(f.deleteCalls(),0);assert.equal(f.driveCalls(),0);
});
test('DELETE ACK loss and post-delete D1 failure retain dispatch and never resend',async t=>{for(const mode of['ack','terminal']){
 const f=await fixture(t),c=f.cases[0];assert.equal((await f.call(c,'verify')).status,200);
 if(mode==='ack'){const raw=f.bucket.delete;f.bucket.delete=async(...args)=>{await raw(...args);throw Error('SYNTHETIC_ACK_LOST');};}
 else f.sqlite.exec("CREATE TRIGGER local_cleanup_receipt_failure BEFORE INSERT ON storage_audit WHEN NEW.action='manual_cleanup_deleted' BEGIN SELECT RAISE(ABORT,'LOCAL_TERMINAL_FAILURE');END");
 assert.equal((await(await f.call(c,'delete')).json()).data.state,'unknown');assert.equal(f.deleteCalls(),1);assert.equal((await(await f.call(c,'status')).json()).data.state,'unknown');
 assert.notEqual((await f.call(c,'delete')).status,200);assert.equal(f.deleteCalls(),1);assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM storage_audit WHERE action='manual_cleanup_dispatch'").first()).n,1);
}});
test('parallel admins cannot verify/delete the same proof; new exports and backup mutations are pinned',async t=>{
 const f=await fixture(t),c=f.cases[0],rival={...c,input:{...c.input,attempt_id:randomUUID()}},rs=await Promise.all([f.call(c,'verify'),f.call(rival,'verify',f.other)]);assert.equal(rs.filter(r=>r.status===200).length,1);assert.equal(f.driveCalls(),1);
 await assert.rejects(f.db.prepare('UPDATE proof_backups SET version=version+1 WHERE file_id=?').bind(c.file.id).run(),/PINNED/);
 await assert.rejects(f.db.prepare("UPDATE storage_capacity SET inventory_id='new' WHERE id=1").run(),/IN_PROGRESS/);
 const winner=rs[0].status===200?c:rival,owner=rs[0].status===200?f.admin:f.other;
 const rs2=await Promise.all([f.call(winner,'delete',owner),f.call(winner,'delete',owner)]);assert.ok(rs2.some(r=>r.status===200));assert.equal(f.deleteCalls(),1);
});
test('manual cleanup requires schema, flag, role, CSRF and original versions',async t=>{
 const f=await fixture(t),c=f.cases[0];assert.equal((await f.call(c,'verify',f.member)).status,403);
 assert.equal((await f.call(c,'verify',{headers:{...f.admin.headers,'X-CSRF-Token':'bad'}})).status,403);
 assert.notEqual((await f.call({...c,input:{...c.input,case_version:1}},'verify')).status,200);
 f.env.R2_MANUAL_CLEANUP_ENABLED='false';assert.equal((await f.call(c,'verify')).status,503);assert.equal(f.deleteCalls(),0);
 const missing=await fixture(t,{manualSchema:false});assert.equal((await missing.call(missing.cases[0],'verify')).status,503);
});
test('manual candidates span pages in stable order; filters/cutoff bind the cursor and lists are read-only',async t=>{
 const f=await fixture(t,{count:25});const base='/api/admin/storage/manual?eligible=yes&campaign_id=MANUAL';
 const first=(await(await f.fetch(base,'GET',undefined,f.admin.headers)).json()).data;assert.equal(first.items.length,20);assert.equal(first.total,25);assert.equal(first.eligible_bytes,75);
 const next=(await(await f.fetch(base+'&summary=0&cutoff='+first.cutoff+'&cursor='+encodeURIComponent(first.next_cursor),'GET',undefined,f.admin.headers)).json()).data;
 assert.equal(next.items.length,5);assert.equal(next.next_cursor,null);assert.equal(new Set([...first.items,...next.items].map(r=>r.file_id)).size,25);
 assert.equal((await f.fetch(base+'&status=rejected&cutoff='+first.cutoff+'&cursor='+encodeURIComponent(first.next_cursor),'GET',undefined,f.admin.headers)).status,400);
 assert.equal((await f.fetch(base+'&summary=1','GET',undefined,f.admin.headers)).status,400);
 const again=(await(await f.fetch(base+'&cutoff='+first.cutoff,'GET',undefined,f.admin.headers)).json()).data;assert.deepEqual(again.items.map(x=>x.file_id),first.items.map(x=>x.file_id));assert.equal(f.driveCalls(),0);assert.equal(f.deleteCalls(),0);
 const removed=f.cases.find(c=>c.file.id===first.items[0].file_id);
 const cleaned=await f.call(removed,'clean');assert.equal(cleaned.status,200,await cleaned.clone().text());
 const remainingUrl='/api/admin/storage/manual?campaign_id=MANUAL&cutoff='+first.cutoff;
 const remaining=(await(await f.fetch(remainingUrl,'GET',undefined,f.admin.headers)).json()).data;
 assert.equal(remaining.total,24);assert.equal(remaining.items.length,20);assert.equal(remaining.eligible_bytes,72);
 const last=(await(await f.fetch(remainingUrl+'&cursor='+encodeURIComponent(remaining.next_cursor),'GET',undefined,f.admin.headers)).json()).data;
 assert.equal(last.items.length,4);assert.equal(last.next_cursor,null);
 assert.deepEqual([...remaining.items,...last.items].map(row=>row.file_id),[...first.items.slice(1),...next.items].map(row=>row.file_id));
});
test('R2 version race and source version changes are refused before DELETE',async t=>{
 const f=await fixture(t),c=f.cases[0],head=f.bucket.head;let calls=0;
 f.bucket.head=async key=>{const o=await head(key);return ++calls===2?{...o,version:'different-native-version'}:o;};
 assert.notEqual((await f.call(c,'verify')).status,200);assert.equal(f.deleteCalls(),0);
 f.bucket.head=head;await f.write('UPDATE proof_backups SET version=version+1 WHERE file_id=?',c.file.id);
 assert.notEqual((await f.call(c,'verify')).status,200);assert.equal(f.deleteCalls(),0);
});
test('batch reject requires a reason and preserves each Case image/member/points with independent audit',async t=>{
 const f=await fixture(t,{count:3,closed:false}),items=f.cases.map(c=>({case_id:c.data.case_id,expected_version:0})),request=(body,actor=f.admin)=>f.fetch('/api/admin/cases/batch-reject','POST',body,actor.headers);
 for(const reason of['',' '.repeat(3),'x'.repeat(501),null])assert.equal((await request({cases:items,reason})).status,400);
 assert.equal((await request({cases:items,reason:'Synthetic reason'},f.member)).status,403);
 const r=await request({cases:items,reason:'Synthetic reason'});assert.equal(r.status,200);assert.equal((await r.json()).data.succeeded,3);
 const rows=(await f.db.prepare('SELECT status,status_reason,version FROM cases').all()).results;assert.ok(rows.every(r=>r.status==='rejected'&&r.status_reason==='Synthetic reason'&&r.version===1));
 assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM admin_audit_logs WHERE action='reject'").first()).n,3);
 assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM point_transactions').first()).n,0);assert.equal(f.deleteCalls(),0);for(const c of f.cases)assert.ok(await f.bucket.head(c.file.object_key));
 const replay=await request({cases:items,reason:'Synthetic reason'});assert.equal((await replay.json()).data.succeeded,3);assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM admin_audit_logs WHERE action='reject'").first()).n,3);
 const status=await f.fetch('/api/admin/cases/batch-reject/status','POST',{cases:items,reason:'other'},f.admin.headers);assert.equal((await status.json()).data.unknown,3);
});
test('batch reject handles mixed eligibility and competing admins using expected version; no extra ledger writes',async t=>{
 const f=await fixture(t,{count:2,closed:false}),a=f.cases[0].data.case_id,b=f.cases[1].data.case_id;
 assert.equal((await f.fetch('/api/admin/cases/'+b+'/review','POST',{action:'approve',expected_version:0},f.admin.headers)).status,200);
 const body={cases:[{case_id:a,expected_version:0},{case_id:b,expected_version:0}],reason:'A'};
 const rs=await Promise.all([f.fetch('/api/admin/cases/batch-reject','POST',body,f.admin.headers),f.fetch('/api/admin/cases/batch-reject','POST',{...body,reason:'B'},f.other.headers)]);const data=await Promise.all(rs.map(r=>r.json()));assert.equal(data.reduce((n,r)=>n+r.data.succeeded,0),1);
 assert.equal((await f.db.prepare('SELECT status FROM cases WHERE case_id=?').bind(b).first()).status,'approved');assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM point_transactions').first()).n,1);
});
test('reject committed then lost ACK reconciles exact actor/reason audit; terminal failure rolls back and stops remainder',async t=>{for(const mode of['ack','terminal']){
 const f=await fixture(t,{count:2,closed:false}),items=f.cases.map(c=>({case_id:c.data.case_id,expected_version:0}));
 if(mode==='terminal')f.sqlite.exec("CREATE TRIGGER local_reject_failure BEFORE INSERT ON admin_audit_logs WHEN NEW.action='reject' BEGIN SELECT RAISE(ABORT,'LOCAL_REJECT_TERMINAL');END");
 else{const db=f.env.DB;let lost=false;f.env.DB={...db,batch:async xs=>{const result=await db.batch(xs);if(!lost&&xs.some(s=>s.sql.includes('UPDATE cases SET status =')&&s.values[0]==='rejected')){lost=true;throw Error('LOCAL_CASE_ACK_LOST');}return result;}};}
 const r=await f.fetch('/api/admin/cases/batch-reject','POST',{cases:items,reason:'Exact audit reason'},f.admin.headers),d=(await r.json()).data;
 if(mode==='ack'){assert.equal(d.succeeded,1);assert.equal(d.results[1].code,'REVIEW_NOT_SUBMITTED');assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM admin_audit_logs WHERE action='reject'").first()).n,1);assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM cases WHERE status='pending'").first()).n,1);}
 else{assert.equal(d.unknown,1);assert.equal(d.results[1].code,'REVIEW_NOT_SUBMITTED');assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM cases WHERE status='pending'").first()).n,2);}
 assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM point_transactions').first()).n,0);
}});
test('overview date windows use Taipei submission dates and reject invalid ranges without writes',async t=>{
 const f=await fixture(t,{count:2,closed:false}),a=f.cases[0],b=f.cases[1];
 await f.write("UPDATE cases SET created_at='2026-10-31T15:59:59.000Z' WHERE id=?",a.row.id);
 await f.write("UPDATE cases SET created_at='2026-10-31T16:00:00.000Z' WHERE id=?",b.row.id);
 const before=(await f.db.prepare('SELECT COUNT(*) n FROM prelaunch_reset_operations').first()).n;
 const r=await f.fetch('/api/admin/overview?from=2026-11-01&to=2026-11-01','GET',undefined,f.admin.headers);assert.equal(r.status,200);const d=(await r.json()).data;assert.equal(d.case_totals.pending,1);assert.equal(d.member_count,null);
 assert.equal((await f.db.prepare('SELECT COUNT(*) n FROM prelaunch_reset_operations').first()).n,before);
 for(const q of['from=bad&to=2026-11-01','from=2026-11-31&to=2026-11-31','from=2026-11-01','from=2026-11-02&to=2026-11-01','from=2026-11-01&from=2026-11-01&to=2026-11-01'])assert.equal((await f.fetch('/api/admin/overview?'+q,'GET',undefined,f.admin.headers)).status,400);
});
test('independent board presentation preserves original fixed guards; audited CAS and ledger scope remain intact',async t=>{
 const f=await fixture(t),before=(await f.db.prepare('SELECT * FROM point_transactions').all()).results,path='/api/admin/leaderboards/system-history/presentation',input={name:'歷史總成績',top_n:20,is_public:false,expected_version:0};
 f.sqlite.exec(fs.readFileSync('migrations-admin-presentation/0001_leaderboard_presentation.sql','utf8'));f.env.ADMIN_LEADERBOARD_PRESENTATION_ENABLED='true';
 let databaseError='';const raw=f.env.DB;f.env.DB={...raw,batch:async xs=>{try{return await raw.batch(xs);}catch(e){databaseError=e.message;throw e;}}};
 const r=await f.fetch(path,'POST',input,f.admin.headers);assert.equal(r.status,200,(await r.clone().text())+' '+databaseError);const data=(await r.json()).data;assert.equal(data.name,input.name);assert.equal(data.version,1);
 const list=(await(await f.fetch('/api/admin/leaderboards','GET',undefined,f.admin.headers)).json()).data;assert.equal(list.system_boards.find(b=>b.leaderboard_id==='system-history').is_public,false);
 const catalog=(await(await f.fetch('/api/leaderboards?view=catalog')).json()).data;assert.equal(catalog.leaderboards.some(b=>b.leaderboard_id==='system-history'),false);
 assert.equal((await f.fetch(path,'POST',input,f.admin.headers)).status,409);assert.equal((await f.fetch(path,'POST',{...input,expected_version:1,vote_type:'Solo'},f.admin.headers)).status,400);
 assert.deepEqual((await f.db.prepare('SELECT * FROM point_transactions').all()).results,before);
 assert.equal(await f.db.prepare('SELECT leaderboard_id FROM leaderboards WHERE leaderboard_id=?').bind('system-history').first(),null);
 assert.equal(list.system_boards.find(b=>b.leaderboard_id==='system-history').type,'all_time');
 assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM admin_audit_logs WHERE action='leaderboard_update'").first()).n,1);
 assert.equal((await f.fetch(path,'POST',{...input,expected_version:1},f.member.headers)).status,403);
});
