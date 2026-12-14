import { actorBindings, REVIEW_AUTH_GUARD } from "./admin-identity.js";
import { statusConflict, reviewTransition, invalidDuplicate, reviewInput } from "./case-review.js";
import { encodeCursor, filterSql } from "../api/admin-validation.js";
import { reviewCampaign } from "./campaign-policy.js";
import { reviewPointStatements } from "./point-ledger.js";
import {AdminError} from './admin-identity.js';
import {EXACT_REVIEW_MATCH} from './case-exact-classification.js';
import {legacyProofMetadata} from './proof-storage-metadata.js';

export const QUEUE_RANK = "CASE WHEN c.status = 'pending' THEN 0 ELSE 1 END";
const STORAGE_COLUMN='(SELECT p.state FROM case_files f LEFT JOIN cold_proofs p ON p.file_id=f.id WHERE f.case_id=c.id ORDER BY f.id LIMIT 1) primary_storage_state';
export const SUMMARY_COLUMNS = `c.case_id, c.created_at, c.updated_at, c.nickname, c.player_id, c.campaign_id,
  c.vote_type, c.vote_date, c.status, c.duplicate_flag, c.version, c.points_awarded,c.source,c.review_stage,c.review_risk_reason,
  (SELECT f.id FROM case_files f WHERE f.case_id=c.id ORDER BY f.id LIMIT 1) primary_file_id,
  ${STORAGE_COLUMN}`;
const readSummary=(db,sql,values,method)=>legacyProofMetadata(db,()=>db.prepare(sql).bind(...values)[method](),()=>db.prepare(sql.replace(STORAGE_COLUMN,'NULL AS primary_storage_state')).bind(...values)[method]());
export async function adminCases(db, page) {
  const { clauses, values } = filterSql(page, "c");
  if (page.cursor) {
    clauses.push(`((${QUEUE_RANK}) > ? OR ((${QUEUE_RANK}) = ? AND (c.created_at < ? OR (c.created_at = ? AND c.id < ?))))`);
    values.push(page.cursor[0], page.cursor[0], page.cursor[1], page.cursor[1], page.cursor[2]);
  }
  const rows = (await readSummary(db,`SELECT ${SUMMARY_COLUMNS}, c.id, (${QUEUE_RANK}) AS priority
    FROM cases c ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""}
    ORDER BY priority, c.created_at DESC, c.id DESC LIMIT ?`,[...values,page.limit+1],'all')).results;
  const selected = rows.slice(0, page.limit), last = selected.at(-1);
  return { cases: selected.map(({ id, priority, ...row }) => row),
    next_cursor: rows.length > page.limit ? encodeCursor([page.scope, last.priority, last.created_at, last.id]) : null };
}
export async function adminCase(db, caseId) {
  const sql = `SELECT ${SUMMARY_COLUMNS}, c.id, c.upload_intent_id, c.member_id, c.note, c.status_reason, c.review_note,
    c.status_updated_at, c.status_updated_by, c.reviewed_at, c.reviewer_id, c.point_status, c.point_transaction_id, d.case_id AS duplicate_of_case_id
    FROM cases c LEFT JOIN cases d ON d.id = c.duplicate_of_case_id WHERE c.case_id = ?`;
  try {
    return await readSummary(db, sql, [caseId], 'first');
  } catch (error) {
    // Existing reviews remain usable during the rollout of the optional notes column.
    if (!/no such column:\s*c\.review_note\b/i.test(String(error))) throw error;
    return readSummary(db, sql.replace('c.review_note,', 'NULL AS review_note,'), [caseId], 'first');
  }
}
export const adminFiles = async (db, id) => (await legacyProofMetadata(db,()=>db.prepare(`SELECT f.id AS file_id,f.content_type,f.size,f.created_at,p.state storage_state
  FROM case_files f LEFT JOIN cold_proofs p ON p.file_id=f.id WHERE f.case_id = ? ORDER BY f.id`).bind(id).all(),()=>db.prepare('SELECT f.id AS file_id,f.content_type,f.size,f.created_at,NULL AS storage_state FROM case_files f WHERE f.case_id=? ORDER BY f.id').bind(id).all())).results;

export async function applyReview(db, actor, row, input, automaticReference = null) {
  const status = reviewTransition(row, input);
  if(input.action==='approve'&&input.exactClassification){
    const reference=await db.prepare(EXACT_REVIEW_MATCH+" ORDER BY other.created_at,other.case_internal_id LIMIT 1").bind(row.id).first();
    if(reference){
      const duplicate={...reviewInput({action:'mark_duplicate',expected_version:input.expectedVersion,
        reason:'R2 已驗證 SHA-256 相同；同會員同活動原案已通過，自動歸類重複投稿。',review_note:input.reviewNote,
        duplicate_of_case_id:reference.case_id},actor.role),initialOnly:input.initialOnly};
      return applyReview(db,actor,row,duplicate,reference);
    }
  }
  const campaign = input.action === "approve" ? await reviewCampaign(db, row) : null;
  let target = null;
  if (input.duplicateCaseId) {
    target = await db.prepare("SELECT id, case_id, status FROM cases WHERE case_id = ?").bind(input.duplicateCaseId).first();
    // A canonical proof is approved/completed, never another pending/duplicate.
    // This also prevents duplicate chains and cycles through normal transitions.
    if (!target || target.id === row.id || !["approved", "completed"].includes(target.status)) throw invalidDuplicate();
  }
  const mutationId = crypto.randomUUID(), now = new Date().toISOString();
  const explanation = input.action === 'complete' ? input.reason ?? row.status_reason : input.reason;
  const reviewNote = input.reviewNote ?? null;
  const writeReviewNote = reviewNote !== null || row.review_note != null;
  const before = JSON.stringify({ status: row.status, version: row.version, duplicate_of_case_id: row.duplicate_of_case_id,
    points_awarded: row.points_awarded, point_status: row.point_status,review_stage:row.review_stage,review_risk_reason:row.review_risk_reason,status_reason:row.status_reason });
  // The unique marker belongs only to this winning UPDATE. A losing UPDATE
  // inserts zero audit rows; an audit failure rolls the entire D1 batch back.
  let result;
  try{result = await db.batch([
    db.prepare(`UPDATE cases SET status = ?, version = version + 1, updated_at = ?, status_reason = ?,
      ${writeReviewNote ? 'review_note = ?,' : ''}
      status_updated_at = ?, status_updated_by = ?, reviewed_at = ?, reviewer_id = ?,
      duplicate_flag = ?, duplicate_of_case_id = ?, last_review_id = ?,review_stage=CASE WHEN ?='flag_detailed' THEN 'detailed' ELSE review_stage END,review_risk_reason=CASE WHEN ?='flag_detailed' THEN ? ELSE review_risk_reason END
      WHERE id = ? AND status = ? AND version = ? AND (?=0 OR (review_stage='initial' AND review_risk_reason IS NULL)) AND ${REVIEW_AUTH_GUARD}
      AND (? IS NULL OR EXISTS (SELECT 1 FROM cases t WHERE t.id = ? AND t.id != cases.id AND t.status IN ('approved', 'completed')))
      AND (? IS NULL OR EXISTS (SELECT 1 FROM campaigns p WHERE p.campaign_id = cases.campaign_id AND p.version = ?
        AND p.status IN ('active', 'closed') AND cases.vote_date BETWEEN p.vote_start_date AND p.vote_end_date))
      ${automaticReference ? `AND EXISTS(SELECT 1 FROM (${EXACT_REVIEW_MATCH}) verified WHERE verified.id=? AND verified.version=?)` : ''}`)
      .bind(status, now, explanation, ...(writeReviewNote ? [reviewNote] : []), now, actor.member.member_id, now, actor.member.member_id,
        target ? 1 : 0, target?.id ?? null, mutationId, input.action,input.action,input.riskReason??null,row.id, row.status, input.expectedVersion,input.initialOnly?1:0,
        ...actorBindings(actor), target?.id ?? null, target?.id ?? null, campaign?.version ?? null, campaign?.version ?? null,
        ...(automaticReference?[row.id,automaticReference.id,automaticReference.version]:[])),
    ...reviewPointStatements(db, actor, row, input, mutationId, now, campaign),
    db.prepare(`INSERT INTO admin_audit_logs (id, created_at, admin_member_id, admin_role, action, target_type,
      target_id, target_version, before_json, after_json, reason)
      SELECT ?, ?, ?, ?, ?, 'case', c.case_id, c.version, ?, json_object('status', c.status, 'version', c.version,
        'duplicate_of_case_id', ?, 'points_awarded', c.points_awarded, 'point_status', c.point_status,
        'transaction_id', c.point_transaction_id, 'campaign_id', c.campaign_id,'review_stage',c.review_stage,'review_risk_reason',c.review_risk_reason${automaticReference?`, 'automatic_exact_review',1,'requested_action','approve','reference_version',?`:''}), ? FROM cases c WHERE c.id = ? AND c.last_review_id = ?`)
      .bind(mutationId, now, actor.member.member_id, actor.role, input.action, before, target?.case_id ?? null, ...(automaticReference?[automaticReference.version]:[]), input.reason, row.id, mutationId),
    db.prepare(`SELECT case_id, status, version, status_updated_at, status_updated_by, points_awarded, point_status,
      point_transaction_id,review_stage,review_risk_reason FROM cases WHERE id = ? AND last_review_id = ?`).bind(row.id, mutationId),
  ]);}catch(error){
    if(String(error?.message).includes('EXACT_DUPLICATE_APPROVAL_BLOCKED'))
      throw new AdminError(409,'EXACT_DUPLICATE_REVIEW_CONFLICT','同會員同活動原案狀態已變更；請重新載入核對，未自動重送。');
    throw error;
  }
  if (result[0].meta.changes !== 1 || result.at(-2).meta.changes !== 1) throw statusConflict();
  return { ...result.at(-1).results[0],
    duplicate_of_case_id: target?.case_id ?? null, ...(automaticReference?{review_outcome:'auto_duplicate'}:{}) };
}

export async function auditLogs(db, page, cutoff) {
  const { clauses, values } = filterSql(page, "a");
  if (cutoff) { clauses.push("a.created_at >= ?"); values.push(cutoff); }
  if (page.cursor) { clauses.push("(a.created_at < ? OR (a.created_at = ? AND a.id < ?))"); values.push(page.cursor[1], page.cursor[1], page.cursor[2]); }
  const rows = (await db.prepare(`WITH all_audit AS (SELECT * FROM admin_audit_logs UNION ALL SELECT * FROM admin_content_audit
    UNION ALL SELECT id,created_at,admin_member_id,admin_role,action,'member',member_id,NULL,
    json_object('status',before_status),json_object('status',after_status),reason FROM member_status_events
    UNION ALL SELECT id,created_at,admin_member_id,admin_role,action,'member',target_member_id,NULL,'{}',
    json_object('outcome',outcome,'send_id',send_id),outcome FROM admin_member_contact_audit
    UNION ALL SELECT send_id,created_at,admin_member_id,admin_role,'member_mail_send','member',target_member_id,NULL,'{}',
    json_object('outcome','ambiguous','send_id',send_id),'ambiguous' FROM admin_member_mail_requests r WHERE NOT EXISTS(SELECT 1 FROM admin_member_contact_audit a WHERE a.send_id=r.send_id))
    SELECT a.id, a.created_at, a.admin_member_id, a.admin_role, a.action, a.target_type,
    a.target_id, a.target_version, a.before_json, a.after_json, a.reason FROM all_audit a
    ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""} ORDER BY a.created_at DESC, a.id DESC LIMIT ?`)
    .bind(...values, page.limit + 1).all()).results;
  const selected = rows.slice(0, page.limit), last = selected.at(-1);
  return { logs: selected.map(({ before_json, after_json, ...row }) => ({ ...row, before: JSON.parse(before_json), after: JSON.parse(after_json) })),
    next_cursor: rows.length > page.limit ? encodeCursor([page.scope, 0, last.created_at, last.id]) : null };
}
