import {batchReviewInput,batchApprove,batchRejectInput,batchReject,initialReviewPage,reviewBatchStatus} from "../lib/review-batch.js";
import {manualReviewBatchInput,manualReviewBatch} from '../lib/manual-review-batch.js';
import { jsonSuccess } from "./response.js";
import { adminHandler } from "./admin-response.js";
import { authDatabase, csrfToken } from "../lib/auth-session.js";
import { AdminError, adminIdentity, adminCsrf, ELEVATED_ROLES } from "../lib/admin-identity.js";
import { CASE_ID_PATTERN } from "../lib/case-keys.js";
import { caseNotFound, reviewInput } from "../lib/case-review.js";
import { adminPage, readReviewJson, UUID_PATTERN } from "./admin-validation.js";
import { adminCases, adminCase, adminFiles, applyReview, auditLogs } from "../lib/admin-store.js";
import {proofStorageState} from '../lib/proof-storage-metadata.js';
import {CLEANED_R2_PROOF_MESSAGE} from '../lib/manual-r2-cleanup.js';
import { allowedMime, UPLOAD_LIMITS } from "./upload-validation.js";
import { adminExactEvidence } from '../lib/proof-exact-hash.js';
import {exactClassificationEnabled,requireExactPolicy,exactDecision} from '../lib/case-exact-classification.js';
import { auditSummary, auditDetail } from '../lib/admin-audit.js';
import { auditCutoff } from '../lib/admin-audit-retention.js';

const pathCaseId = url => {
  const id = url.pathname.split("/")[4];
  if (!CASE_ID_PATTERN.test(id ?? "")) throw caseNotFound();
  return id;
};
const requireCase = async (db, url) => {
  const row = await adminCase(db, pathCaseId(url));
  if (!row) throw caseNotFound();
  return row;
};

export const currentAdmin = adminHandler(async (env, _url, request) => {
  const actor = await adminIdentity(request, env);
  return jsonSuccess({ member_id: actor.member.member_id, role: actor.role, csrf_token: await csrfToken(actor.member, env) });
});
export const listAdminCases = adminHandler(async (env, url, request) => {
  await adminIdentity(request, env);
  return jsonSuccess(await adminCases(authDatabase(env), adminPage(url)));
});
export const getAdminOverview = adminHandler(async (env, url, request) => {
  await adminIdentity(request, env);
  const p=url.searchParams,range=p.size>0;
  const valid=v=>/^\d{4}-\d{2}-\d{2}$/.test(v??'')&&Number.isFinite(Date.parse(v+'T00:00:00Z'))&&new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v;
  const invalid=()=>new AdminError(400,'INVALID_ADMIN_QUERY','請指定有效且開始早於結束的投稿日期時間區間。');
  const precise=p.has('from_at')||p.has('to_at'),keys=precise?['from_at','to_at']:['from','to'];
  if([...p.keys()].some(k=>!keys.includes(k))||range&&keys.some(k=>p.getAll(k).length!==1))throw invalid();
  let start=null,end=null;
  if(range&&precise){
    // Require an explicit offset; Date.parse alone accepts rolled-over dates and local time.
    const instant=value=>{
      const match=/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value??'');
      if(!match||match[0]!==value||!valid(match[1])||value.endsWith('-00:00'))throw invalid();
      const time=Date.parse(value);if(!Number.isFinite(time)||new Date(time).toISOString().length!==24)throw invalid();return time;
    };
    const from=instant(p.get('from_at')),to=instant(p.get('to_at'));
    if(from>=to)throw invalid();start=new Date(from).toISOString();end=new Date(to).toISOString();
  }else if(range){
    if(!valid(p.get('from'))||!valid(p.get('to'))||p.get('from')>p.get('to'))throw invalid();
    start=new Date(p.get('from')+'T00:00:00+08:00').toISOString();
    end=new Date(Date.parse(p.get('to')+'T00:00:00+08:00')+86400000).toISOString();
  }
  const db=authDatabase(env),results = await db.batch([
    ...(!range?[db.prepare("SELECT COUNT(*) AS member_count FROM members")]:[]),
    db.prepare(`SELECT status,COUNT(*) AS count FROM cases ${range?'WHERE created_at>=? AND created_at<?':''} GROUP BY status`).bind(...(range?[start,end]:[])),
  ]);
  const cases=results.at(-1);
  const counts = Object.fromEntries(['pending','approved','completed','rejected','duplicate','revoked'].map(k=>[k,0]));
  for (const row of cases.results) counts[row.status] = row.count;
  return jsonSuccess({member_count:range?null:results[0].results[0].member_count,case_counts:counts,
    case_totals:{pending:counts.pending,approved:counts.approved+counts.completed,rejected:counts.rejected+counts.duplicate,revoked:counts.revoked}});
});
export const getAdminCase = adminHandler(async (env, url, request) => {
  await adminIdentity(request, env);
  const db = authDatabase(env), { id, upload_intent_id, ...row } = await requireCase(db, url);
  let classification=null;
  if(upload_intent_id&&exactClassificationEnabled(env)){await requireExactPolicy(env);classification=await exactDecision(db,id);if(classification)classification.current_case_status=row.status;}
  return jsonSuccess({ ...row, review_note: row.review_note ?? row.status_reason, files: await adminFiles(db, id), duplicate_evidence:upload_intent_id
    ?classification?{policy:'automatic_exact_v1',hash_state:'verified',classification}:null
    :await adminExactEvidence(db,id) });
});
export const reviewAdminCase = adminHandler(async (env, url, request) => {
  const actor = await adminIdentity(request, env);
  await adminCsrf(request, env, actor);
  const input = {...reviewInput(await readReviewJson(request), actor.role),exactClassification:exactClassificationEnabled(env)}, db = authDatabase(env);
  const row = await requireCase(db, url);
  return jsonSuccess(await applyReview(db, actor, row, input));
});
export const getAdminProof = adminHandler(async (env, url, request) => {
  await adminIdentity(request, env);
  const caseId = pathCaseId(url), fileId = url.pathname.split("/")[6];
  const missing = () => new AdminError(404, "PROOF_NOT_FOUND", "Proof not found");
  if (!UUID_PATTERN.test(fileId ?? "")) throw missing();
  const file = await authDatabase(env).prepare(`SELECT f.object_key, f.content_type, f.size, f.etag FROM case_files f
    JOIN cases c ON c.id = f.case_id WHERE c.case_id = ? AND f.id = ?`).bind(caseId, fileId).first();
  if (!file) throw missing();
  return privateProofResponse(env,file);
});
function archivedProof(lifecycle) {
  let source;
  try { source=JSON.parse(lifecycle.verification_context)?.archive_source; } catch {}
  if(source==='none')return new AdminError(410,'PROOF_CLEANED_FROM_R2',CLEANED_R2_PROOF_MESSAGE);
  if(source==='export')return new AdminError(410,'PROOF_ARCHIVED_IN_EXPORT','圖片已清理，請從已確認下載的匯出 ZIP 取得原圖。');
  return new AdminError(410,'PROOF_ARCHIVED_IN_DRIVE','圖片已清理，備份保存在 Google Drive');
}
export async function privateProofResponse(env,file) {
  const lifecycle=await proofStorageState(env.DB,file.object_key);
  if(lifecycle?.state==='cold')throw archivedProof(lifecycle);
  if(lifecycle?.state==='deleting')throw new AdminError(409,'PROOF_CLEANUP_PENDING','圖片清理結果待確認，暫不提供讀取。');
  let object = await env.PROOFS_BUCKET.get(file.object_key);
  if (!object) {
    const archived=await proofStorageState(env.DB,file.object_key);
    if(archived?.state==='cold')throw archivedProof(archived);
    throw new AdminError(404,'PROOF_NOT_FOUND','Proof not found');
  }
  if (!allowedMime(file.content_type) || object.httpMetadata?.contentType !== file.content_type ||
      object.size !== file.size || object.etag !== file.etag || object.size > UPLOAD_LIMITS.maxFileBytes || object.size <= 0) {
    await object.body.cancel();
    throw new AdminError(409, "PROOF_INTEGRITY_ERROR", "Proof integrity check failed");
  }
  // Only verified raster types; never forward untrusted object response headers.
  return new Response(object.body, { headers: { "Content-Type": file.content_type, "Content-Length": String(object.size),
    "Content-Disposition": "inline", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin", "Content-Security-Policy": "default-src 'none'; sandbox",
    "Referrer-Policy": "no-referrer" } });
}
export const listAdminAudit = adminHandler(async (env, url, request) => {
  await adminIdentity(request, env, ELEVATED_ROLES);
  const page=adminPage(url,true);
  const db=authDatabase(env);
  return jsonSuccess(await (page.summary?auditSummary(db,page):auditLogs(db,page,auditCutoff())));
});
const getAdminAuditDetail=adminHandler(async(env,url,request)=>{
  await adminIdentity(request,env,ELEVATED_ROLES);
  return jsonSuccess(await auditDetail(authDatabase(env),url));
});

export const approveAdminBatch=adminHandler(async(env,_url,request)=>{const actor=await adminIdentity(request,env);await adminCsrf(request,env,actor);const items=batchReviewInput(await readReviewJson(request));return jsonSuccess(await batchApprove(authDatabase(env),actor,items,{exactClassification:exactClassificationEnabled(env)}));});
const rejectBatch=statusOnly=>adminHandler(async(env,url,request)=>{
 const actor=await adminIdentity(request,env);await adminCsrf(request,env,actor);
 if(url.search)throw new AdminError(400,'INVALID_REVIEW_BATCH','Unexpected query');
 const {items,reason}=batchRejectInput(await readReviewJson(request),actor.role);
 return jsonSuccess(await batchReject(authDatabase(env),actor,items,reason,{statusOnly}));
});
const initialReview = adminHandler(async(env,url,request)=>{
  await adminIdentity(request,env);return jsonSuccess(await initialReviewPage(authDatabase(env),url));
});
const selectedReview=statusOnly=>adminHandler(async(env,url,request)=>{
 const actor=await adminIdentity(request,env);await adminCsrf(request,env,actor);
 if(url.search)throw new AdminError(400,'INVALID_REVIEW_BATCH','Unexpected query');
 const {items,input}=manualReviewBatchInput(await readReviewJson(request),actor.role);
 return jsonSuccess(await manualReviewBatch(authDatabase(env),actor,items,input,{statusOnly,exactClassification:exactClassificationEnabled(env)}));
});
const batchStatus = adminHandler(async(env,url,request)=>{
  await adminIdentity(request,env);
  if([...url.searchParams.keys()].some(k=>k!=='items')||url.searchParams.getAll('items').length!==1)throw new AdminError(400,'INVALID_REVIEW_BATCH','Invalid batch');
  let parsed;try{parsed=JSON.parse(url.searchParams.get('items'));}catch{throw new AdminError(400,'INVALID_REVIEW_BATCH','Invalid batch');}
  return jsonSuccess(await reviewBatchStatus(authDatabase(env),batchReviewInput({cases:parsed})));
});
const exactRoutes = new Map([
  ["/api/admin/cases/batch-review",{method:"POST",handler:selectedReview(false)}],
  ["/api/admin/cases/batch-review/status",{method:"POST",handler:selectedReview(true)}],
  ["/api/admin/cases/batch-reject",{method:"POST",handler:rejectBatch(false)}],
  ["/api/admin/cases/batch-reject/status",{method:"POST",handler:rejectBatch(true)}],
  ["/api/admin/cases/initial-review",{method:"GET",handler:initialReview}],
  ["/api/admin/cases/batch-status",{method:"GET",handler:batchStatus}],
  ["/api/admin/cases/batch-approve",{method:"POST",handler:approveAdminBatch}],
  ["/api/admin/me", { method: "GET", handler: currentAdmin }],
  ["/api/admin/overview", { method: "GET", handler: getAdminOverview }],
  ["/api/admin/cases", { method: "GET", handler: listAdminCases }],
  ["/api/admin/audit-logs", { method: "GET", handler: listAdminAudit }],
]);
export function adminRoute(path) {
  if (exactRoutes.has(path)) return exactRoutes.get(path);
  if(/^\/api\/admin\/audit-logs\/[^/]+$/.test(path))return {method:'GET',handler:getAdminAuditDetail};
  if (/^\/api\/admin\/cases\/[^/]+$/.test(path)) return { method: "GET", handler: getAdminCase };
  if (/^\/api\/admin\/cases\/[^/]+\/review$/.test(path)) return { method: "POST", handler: reviewAdminCase };
  if (/^\/api\/admin\/cases\/[^/]+\/files\/[^/]+$/.test(path)) return { method: "GET", handler: getAdminProof };
}
