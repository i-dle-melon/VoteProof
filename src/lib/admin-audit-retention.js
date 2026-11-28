const retentionMs = 7 * 86400 * 1000;
const pageSize = 100;
const intervalSeconds = 45 * 60;
const expiredSession = 'expires_at<=? AND elevated_until<=? AND reauthenticated_until<=? AND google_authenticated_until<=?';

export const auditCutoff = (now = Date.now()) => new Date(now - retentionMs).toISOString();

const tables = [
  ['admin_audit_logs', `r.target_type='case' AND EXISTS(
    SELECT 1 FROM cases c WHERE c.case_id=r.target_id AND (
      c.last_review_id=r.id OR (r.action='approve' AND c.status IN ('approved','completed'))
      OR (r.action='reject' AND c.status='rejected' AND c.version=r.target_version)
    )
  )`],
  ['admin_content_audit', '0'],
  ['member_status_events', `r.action='member_block' AND r.sequence=(
    SELECT MAX(e.sequence) FROM member_status_events e WHERE e.member_id=r.member_id AND e.action='member_block'
  )`],
  ['admin_member_contact_audit', 'r.send_id IS NOT NULL'],
];

// The existing authenticated safety-inventory schedule runs this small,
// separate transaction. Each page advances past protected evidence.
export async function pruneAdminAudit(db, now = Date.now()) {
  const seconds = Math.floor(now / 1000);
  const expiredSessionArgs = [seconds - retentionMs / 1000, seconds, seconds, seconds];
  let control;
  try {
    control = await db.prepare(`SELECT next_at,cursors,EXISTS(
      SELECT 1 FROM auth_sessions WHERE ${expiredSession}
    ) AS expired_sessions FROM admin_audit_retention
    WHERE id=1 AND active_cutoff IS NULL AND next_at<=?`).bind(...expiredSessionArgs, seconds).first();
  } catch (error) {
    if (/no such table:\s*admin_audit_retention\b/i.test(String(error))) return;
    throw error;
  }
  if (!control) return;
  const cutoff = auditCutoff(now);
  const cursors = JSON.parse(control.cursors);
  const next = {};
  const deletes = [];
  const enabled = 'EXISTS(SELECT 1 FROM admin_audit_retention WHERE id=1 AND active_cutoff=?)';

  const active = tables.filter(([name]) => cursors[name] !== false);
  const pages = active.length ? await db.batch(active.map(([name, retain]) => {
    const cursor = cursors[name];
    return db.prepare(`SELECT r.id,r.created_at,(${retain}) AS retain FROM ${name} r
      WHERE r.created_at<? ${cursor ? 'AND (r.created_at,r.id)>(?,?)' : ''}
      ORDER BY r.created_at,r.id LIMIT ?`)
      .bind(cutoff, ...(cursor ?? []), pageSize);
  })) : [];
  for (const [name] of tables) next[name] = false;
  for (const [i,{results}] of pages.entries()) {
    const [name] = active[i];
    const last = results.at(-1);
    next[name] = results.length === pageSize ? [last.created_at,last.id] : false;
    const ids = results.filter(row => !row.retain).map(row => row.id);
    if (ids.length) {
      deletes.push(db.prepare(`DELETE FROM ${name}
        WHERE id IN (SELECT value FROM json_each(?)) AND created_at<? AND ${enabled}`)
        .bind(JSON.stringify(ids), cutoff, cutoff));
    }
  }
  if (control.expired_sessions) {
    // Old session tokens can no longer authenticate. Keep recent expired rows
    // and any still carrying an active elevation/reauthentication window.
    deletes.push(db.prepare(`DELETE FROM auth_sessions WHERE token_hash IN (
      SELECT token_hash FROM auth_sessions WHERE ${expiredSession} ORDER BY expires_at LIMIT ?
    ) AND ${enabled}`).bind(...expiredSessionArgs, pageSize, cutoff));
  }
  const nextCursors = JSON.stringify(Object.values(next).every(value => value === false) ? {} : next);
  if (!deletes.length && nextCursors === control.cursors) return;

  // A lost acknowledgement cannot leave an unlocked retention permit.
  await db.batch([
    db.prepare('UPDATE admin_audit_retention SET active_cutoff=? WHERE id=1 AND next_at=? AND active_cutoff IS NULL')
      .bind(cutoff, control.next_at),
    ...deletes,
    db.prepare('UPDATE admin_audit_retention SET active_cutoff=NULL,next_at=?,cursors=? WHERE id=1 AND active_cutoff=?')
      .bind(seconds + intervalSeconds, nextCursors, cutoff),
  ]);
}
