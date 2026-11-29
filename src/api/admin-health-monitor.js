// Legacy 0028, metadata only. Never infer old DELETE completion from zero signals.
import {adminHandler} from './admin-response.js';
import {jsonSuccess} from './response.js';
import {adminIdentity,ELEVATED_ROLES,AdminError} from '../lib/admin-identity.js';
import {authDatabase,authKey,authMac} from '../lib/auth-session.js';
import {equalQueryHash} from '../lib/case-keys.js';
import {STORAGE,capacityAccountingOnly,uploadCapacityBlocked} from '../lib/storage-capacity.js';
import {safetyInventorySummary} from '../lib/storage-safety-inventory.js';
import {backupReadiness} from '../lib/drive-backup-relay.js';
import {backupNotCleaned} from '../lib/proof-backup-store.js';
import {encodeCursor} from './admin-validation.js';

const LIMIT=20,WINDOW=1000,SENTINEL=1001,SCHEMA='p1_legacy_0028_v1';
const SAFETY_FRESH_SECONDS=2*3600;
const DRIVE_QUOTA_FRESH_SECONDS=3600;
const invalid=()=>new AdminError(400,'INVALID_HEALTH_QUERY','監控篩選或分頁參數無效。');
const types=['all','backup','capacity','cleanup','operation'],statuses=['all','pending','manual','resolved'];
function options(url){
 const q=url.searchParams;
 if([...q.keys()].some(k=>!['type','status','from','to','cursor'].includes(k)||q.getAll(k).length!==1))throw invalid();
 const type=q.get('type')??'all',status=q.get('status')??'all',from=q.get('from')??'',to=q.get('to')??'';
 if(!types.includes(type)||!statuses.includes(status))throw invalid();
 const date=d=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(d))throw invalid();const at=Date.parse(d+'T00:00:00+08:00');if(!Number.isFinite(at)||new Date(at+28800000).toISOString().slice(0,10)!==d)throw invalid();return at/1000;};
 const since=from?date(from):null,before=to?date(to)+86400:null;if(since!==null&&before!==null&&since>=before)throw invalid();
 return {type,status,since,before,scope:JSON.stringify([type,status,from,to]),raw:q.get('cursor')};
}
// MATERIALIZED LIMIT precedes eligibility/date/order predicates. Row1001 is
// only a truncation sentinel. All subsequent work uses <=1000 picked rows.
function cte(table,columns,bounds,qualifying='1=1'){
 return `WITH recent AS MATERIALIZED (SELECT rowid AS seq,${columns} FROM ${table}
 WHERE ${qualifying} ${bounds?'AND rowid BETWEEN ? AND ?':''} ORDER BY rowid DESC LIMIT ${SENTINEL}),
 picked AS MATERIALIZED (SELECT * FROM recent ORDER BY seq DESC LIMIT ${WINDOW})`;
}
const meta=`(SELECT COUNT(*) FROM recent) sampled_rows,(SELECT MIN(seq) FROM picked) lo,(SELECT MAX(seq) FROM picked) hi`;
function counter(db,table,columns,predicate,bind=[]){
 return db.prepare(`${cte(table,columns)} SELECT ${meta},(SELECT COUNT(*) FROM picked WHERE ${predicate}) observed_count`).bind(...bind);
}
function count(row){return {count:row.sampled_rows>=SENTINEL?null:row.observed_count,
 observed_count:row.observed_count,coverage:row.sampled_rows>=SENTINEL?'partial_window':'complete_table',
 window_limit:WINDOW,truncated:row.sampled_rows>=SENTINEL};}
async function storageSummary(env,cap,now){
 const safety=await safetyInventorySummary(env);
 const latest=safety?.latest;
 const snapshot=latest&&Number.isSafeInteger(latest.observed_at)&&latest.observed_at>0&&
  Number.isSafeInteger(latest.bytes)&&latest.bytes>=0&&Number.isSafeInteger(latest.objects)&&latest.objects>=0
  ?{observed_at:latest.observed_at,bytes:latest.bytes,objects:latest.objects,
    stale:latest.observed_at>now||now-latest.observed_at>SAFETY_FRESH_SECONDS}:null;
 const observe=capacityAccountingOnly(env)&&cap.upload_policy==='observe';
 return {used_bytes:cap.observed_at===null?null:cap.used_bytes,reserved_bytes:cap.reserved_bytes,budget_bytes:STORAGE.budget,
  observed_at:cap.observed_at,trusted_until:cap.trusted_until,anomaly:cap.anomaly,
  blocked:uploadCapacityBlocked(cap,capacityAccountingOnly(env)),upload_policy:observe?'observe':'enforced',
  snapshot_stale:!cap.trusted_until||cap.trusted_until<=now||Boolean(cap.inventory_dirty)||cap.observed_at===null,
  inventory_invalidated:Boolean(cap.inventory_dirty),safety_snapshot:snapshot,
  manual_cleanup_enabled:env.R2_MANUAL_CLEANUP_ENABLED==='true',
  cleanup_mode:env.STORAGE_CLEANUP_LIVE_ENABLED==='true'?'live':'dry-run'};
}
const summary=adminHandler(async(env,url,request)=>{
 await adminIdentity(request,env,ELEVATED_ROLES);
 if(url.searchParams.size===1&&url.searchParams.getAll('view').length===1&&url.searchParams.get('view')==='overview')return quickSummary(env);
 if(url.search)throw invalid();
 const now=Math.floor(Date.now()/1000),db=authDatabase(env);
 const rows=await db.batch([
  counter(db,'proof_backups','file_id,provider,status',`provider='google_drive' AND status='failed' AND ${backupNotCleaned('picked.file_id')}`),
  counter(db,'storage_alerts','kind,created_at',"kind='cleanup_failed' AND created_at>=?",[now-86400]),
  counter(db,'storage_reservations','state',"state='reserved'"),
  counter(db,'proof_upload_intents','write_token IS NOT NULL AS pinned','pinned=1'),
  db.prepare('SELECT * FROM storage_capacity WHERE id=1'),
 ]);
 const [backup,cleanup,reservations,pins]=rows.slice(0,4).map(r=>count(r.results[0])),cap=rows[4].results[0];
 if(!cap)throw new AdminError(503,'ADMIN_SERVICE_UNAVAILABLE','容量狀態尚未取得。');
 return jsonSuccess({schema_compatibility:SCHEMA,checked_at:now,
  upload_failures:{count:null,coverage:'partial_coverage',message:'上傳失敗歷史覆蓋不完整，UNKNOWN，不能視為 0。'},
  backup_failures:{...backup,scope:'current_failed'},cleanup_failures:{...cleanup,scope:'last_24_hours',mode:env.STORAGE_CLEANUP_LIVE_ENABLED==='true'?'live':'dry-run'},
  pending_operations:{count:null,coverage:'partial_coverage',active:null,unknown:null,archive_dispatches:null,
   reservations:reservations.count,write_pins:pins.count,legacy_ack_unverified:true,
   known_signals:{reservations,write_pins:pins},
   unsupported:['image_mutation_operations','storage_archive_dispatches','image_maintenance_control']},
  storage:await storageSummary(env,cap,now),
  coverage:{upload:'partial_coverage',backup:backup.coverage,cleanup:cleanup.coverage,operation:'unsupported',legacy_delete_ack:'unknown'},
  window_limit:WINDOW});
});
// Present-state probes only. Bound backup lookups even when most jobs refer to
// cold images and there is no remaining actionable job of that status.
const backupSignal=status=>`EXISTS(SELECT 1 FROM (
 SELECT file_id FROM proof_backups WHERE status='${status}' AND provider='google_drive'
 ORDER BY created_at DESC,id DESC LIMIT 25
) b WHERE ${backupNotCleaned('b.file_id')}) ${status}`;
function uploadCheck(settings,storage,now){
 const lastSuccess=settings.last_submission_at;
 const evidence=Number.isSafeInteger(lastSuccess)&&lastSuccess>0&&lastSuccess<=now?lastSuccess:null;
 let state='unknown',message='尚未取得投稿開關。';
 if(settings.anomaly){state='abnormal';message='容量資料異常。';}
 else if(storage.blocked){state='abnormal';message='容量保護目前拒絕新寫入。';}
 else if(settings.submissions_enabled===0){state='paused';message='投稿開關已關閉。';}
 else if(settings.submissions_enabled===1){state='open';message=evidence?'投稿開關已開放。':'投稿開關已開放，目前沒有成功投稿紀錄。';}
 return {state,message,last_success_at:evidence};
}
function backupCheck(env,signals,quota,now){
 const readiness=backupReadiness(env);
 const hasQuota=quota?.state==='known'||quota?.state==='unlimited';
 const observed=quota?.observed_at;
 const timestamp=hasQuota&&Number.isSafeInteger(observed)&&observed>0&&observed<=now+120?observed:null;
 const fresh=timestamp!==null&&now-timestamp<=DRIVE_QUOTA_FRESH_SECONDS;
 let state='unknown',message='尚未收到可用的 Drive 容量快照。請到「Google Drive 備份」查看同步狀態。';
 if(!readiness.enabled){state='paused';message='Google Drive 備份已關閉。';}
 else if(!readiness.ready){state='abnormal';message='Google Drive 備份缺少連線設定。';}
 else if(signals.blocked){state='abnormal';message='備份程序已暫停，請查看 Google Drive 備份。';}
 else if(signals.failed){state='abnormal';message='近期工作抽查發現備份失敗，請查看事件或 Google Drive 備份。';}
 else if(quota?.state==='error'){state='abnormal';message='最近一次 Drive 容量快照取得失敗。請到「Google Drive 備份」查看。';}
 else if(signals.processing||signals.pending){state='pending';message='近期工作抽查有排隊或處理中的備份。';}
 else if(fresh){state='connected';message='已收到有效的 Drive 容量快照，近期工作抽查未發現備份異常。';}
 else if(timestamp!==null){state='stale';message='Drive 容量快照已過期，等待下次同步。';}
 return {state,message,quota_observed_at:timestamp};
}
async function quickSummary(env){
 const now=Math.floor(Date.now()/1000),db=authDatabase(env),r=await db.batch([
  db.prepare(`SELECT k.*,s.submissions_enabled,
   (SELECT unixepoch(created_at) FROM cases ORDER BY created_at DESC LIMIT 1) last_submission_at
   FROM storage_capacity k LEFT JOIN submission_settings s ON s.id=1 WHERE k.id=1`),
  db.prepare(`SELECT ${['failed','processing','pending'].map(backupSignal).join(',')},
   (SELECT blocked_error_code FROM backup_processor_lock WHERE id=1) blocked`),
  db.prepare('SELECT observed_at,state FROM drive_quota_snapshots ORDER BY received_at DESC,rowid DESC LIMIT 1')
 ]),s=r[0].results[0],b=r[1].results[0],quota=r[2].results[0];
 if(!s)throw new AdminError(503,'ADMIN_SERVICE_UNAVAILABLE','容量狀態尚未取得。');
 const storage=await storageSummary(env,s,now);
 const freshSafety=storage.safety_snapshot?.stale===false;
 const fresh=freshSafety||!storage.snapshot_stale;
 return jsonSuccess({schema_compatibility:SCHEMA,view:'overview',checked_at:now,
  checks:{api:{state:'normal',message:'本次管理API及D1讀取成功；不代表全站每個API都已驗收。'},
   upload:uploadCheck(s,storage,now),
   storage:{state:s.anomaly?'abnormal':fresh?'normal':'unknown',message:s.anomaly?'容量資料異常。':freshSafety?'最新安全盤點在有效時間內。':fresh?'最近可信的容量盤點仍有效。':'等待新一輪容量盤點。'},
   backup:backupCheck(env,b,quota,now)},
  storage,
  coverage:{upload:'settings_and_last_case',backup:'recent_jobs_and_quota_snapshot',legacy_delete_ack:'unknown'},message:'只顯示已取得證據；技術訊號與固定歷史窗口按需載入。'});
}
const pendingR2="(pending_r2>0 OR (state='unknown' AND r2_writes>0))";
const sources={
 backup:{table:'proof_backups',prefix:'backup:',columns:'id,file_id,created_at,provider,status,last_error_code',
  eligible:`provider='google_drive' AND status='failed' AND ${backupNotCleaned('picked.file_id')}`,state:"'pending'",code:"coalesce(last_error_code,'BACKUP_FAILED')",kind:"'backup'"},
 alert:{table:'storage_alerts',prefix:'alert:',columns:'id,created_at,kind,state',eligible:'1=1',
  state:"CASE WHEN kind='recovered' AND state!='ambiguous' THEN 'resolved' WHEN state='ambiguous' THEN 'manual' ELSE 'pending' END",
  code:'kind',kind:"CASE WHEN kind='cleanup_failed' THEN 'cleanup' ELSE 'capacity' END"},
 audit:{table:'storage_audit',prefix:'audit:',columns:'id,created_at,action',
  eligible:"action IN ('alert_ambiguous','alert_rejected','alert_recipient_unavailable')",
  state:"CASE WHEN action='alert_ambiguous' THEN 'manual' ELSE 'pending' END",code:'action',kind:"'capacity'"},
 operation:{table:'prelaunch_reset_operations',prefix:'operation:',columns:'id,unixepoch(started_at) created_at',
  qualifying:pendingR2,eligible:'created_at IS NOT NULL',state:"'manual'",code:"'R2_WRITE_UNCONFIRMED'",kind:"'operation'"},
};
const selected=(type,withOperations)=>type==='all'?['backup','alert','audit',...(withOperations?['operation']:[])]:type==='backup'?['backup']:type==='capacity'?['alert','audit']:type==='cleanup'?['alert']:withOperations?['operation']:[];
function eventQuery(db,tag,opt,bounds,after){
 const s=sources[tag],where=[s.eligible],bind=bounds?[bounds[0],bounds[1]]:[];
 if(opt.type==='cleanup')where.push("kind='cleanup_failed'");else if(opt.type==='capacity'&&tag==='alert')where.push("kind!='cleanup_failed'");
 if(opt.status!=='all'){where.push(`(${s.state})=?`);bind.push(opt.status);}
 if(opt.since!==null){where.push('created_at>=?');bind.push(opt.since);}
 if(opt.before!==null){where.push('created_at<?');bind.push(opt.before);}
 if(after){where.push(`(created_at<? OR (created_at=? AND ('${s.prefix}'||id)<?))`);bind.push(after[0],after[0],after[1]);}
 return db.prepare(`${cte(s.table,s.columns,bounds,s.qualifying)} SELECT ${meta},
 (SELECT json_group_array(json_object('id',id,'created_at',created_at,'code',code,'status',status,'type',type)) FROM
 (SELECT '${s.prefix}'||id AS id,created_at,${s.code} AS code,${s.state} AS status,${s.kind} AS type
 FROM picked WHERE ${where.join(' AND ')} ORDER BY created_at DESC,id DESC LIMIT ${LIMIT+1})) events_json`).bind(...bind);
}
async function readCursor(raw,opt,tags,key,actor){
 if(raw===null)return null;
 try{
  if(raw.length>4000||!/^[A-Za-z0-9_-]+$/.test(raw))throw Error();
  const x=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(raw.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0))));
  if(!Array.isArray(x)||x.length!==2||typeof x[1]!=='string'||!/^[a-f0-9]{64}$/.test(x[1]))throw Error();
  const v=x[0];if(!Array.isArray(v)||v.length!==6||v[0]!==1||v[1]!==opt.scope||!Number.isSafeInteger(v[2])||v[2]<Date.now()/1000||v[2]>Date.now()/1000+1801||
   !Array.isArray(v[3])||v[3].length!==tags.length||!Number.isSafeInteger(v[4])||v[4]<0||typeof v[5]!=='string'||v[5].length>220)throw Error();
  for(const [i,w]of v[3].entries())if(!Array.isArray(w)||w.length!==4||w[0]!==tags[i]||!Number.isSafeInteger(w[1])||!Number.isSafeInteger(w[2])||w[1]<0||w[2]<w[1]||typeof w[3]!=='boolean')throw Error();
  if(!equalQueryHash(x[1],await authMac(key,'p1-health-window',JSON.stringify([actor,v]))))throw Error();
  return {windows:v[3],after:[v[4],v[5]],until:v[2]};
 }catch{throw invalid();}
}
const events=adminHandler(async(env,url,request)=>{
 const actor=await adminIdentity(request,env,ELEVATED_ROLES),opt=options(url),tags=selected(opt.type,Boolean(env.PRELAUNCH_RESET_CONTEXT)),key=await authKey(env);
 const prior=await readCursor(opt.raw,opt,tags,key,actor.member.member_id),db=authDatabase(env);
 const results=tags.length?await db.batch(tags.map((tag,i)=>eventQuery(db,tag,opt,prior?.windows[i].slice(1,3),prior?.after))):[];
 const windows=[],rows=[];
 for(const [i,r]of results.entries()){
  const m=r.results[0],initial=prior?.windows[i];windows.push(initial??[tags[i],m.lo??0,m.hi??0,m.sampled_rows>=SENTINEL]);
  rows.push(...JSON.parse(m.events_json??'[]'));
 }
 rows.sort((a,b)=>b.created_at-a.created_at||(a.id<b.id?1:a.id>b.id?-1:0));
 const page=rows.slice(0,LIMIT),last=page.at(-1),until=prior?.until??Math.floor(Date.now()/1000)+1800;
 let next=null;if(rows.length>LIMIT){const value=[1,opt.scope,until,windows,last.created_at,last.id];next=encodeCursor([value,await authMac(key,'p1-health-window',JSON.stringify([actor.member.member_id,value]))]);}
 return jsonSuccess({schema_compatibility:SCHEMA,events:page,next_cursor:next,page_size:LIMIT,count:null,
  coverage:!tags.length?'unsupported':windows.some(w=>w[3])?'partial_window':'recorded_only',window_limit:WINDOW,
  source_windows:windows.map(w=>({source:w[0],truncated:w[3]})),legacy_delete_ack:'unknown',
  message:!tags.length?'UNSUPPORTED：0028 無完整作業追蹤；舊 DELETE／ACK 為 UNKNOWN。':'僅固定來源窗口內的已記錄事件；窗口以外及未記錄歷史均非零筆證明。',
  live_status_note:'固定窗口不含後來新增紀錄；既有作業狀態仍可能正常更新，並非跨請求資料庫快照。'});
});
export function adminHealthMonitorRoute(path){
 if(path==='/api/admin/health-monitor/summary')return{method:'GET',handler:summary};
 if(path==='/api/admin/health-monitor/events')return{method:'GET',handler:events};
}
