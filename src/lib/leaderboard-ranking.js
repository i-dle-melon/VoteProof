// Fixed SQL, evaluated entirely inside the publish transaction. No client SQL.
// A member reaches their final pair at the start of its final uninterrupted
// suffix. Departing and later returning resets this time (including reversals).
const storedScope = `
  SELECT t.*, CASE WHEN t.category IN ('proof_approved','proof_reapproved') THEN 1
    WHEN t.category = 'proof_revoked' THEN -1 ELSE 0 END AS proof_delta
  FROM point_transactions t JOIN leaderboards b ON b.leaderboard_id = ?
  WHERE (b.campaign_id IS NULL OR t.campaign_id = b.campaign_id)
    AND (b.vote_type IS NULL OR t.vote_type = b.vote_type)
    AND (b.type != 'custom' OR t.vote_date BETWEEN b.start_date AND b.end_date)`;
// Only trusted, fixed application scopes are supplied here; values stay bound.
// Live public reads and audited manual snapshots share the exact ranking tail.
export const rankingCte = scope => `WITH scoped AS (${scope}), history AS (
  SELECT *, ROW_NUMBER() OVER w AS step, SUM(points) OVER w AS running_points,
    SUM(proof_delta) OVER w AS running_proofs FROM scoped
  WINDOW w AS (PARTITION BY member_id ORDER BY created_at, CASE WHEN category = 'proof_revoked' THEN 1 ELSE 0 END, transaction_id ROWS UNBOUNDED PRECEDING)
), totals AS (
  SELECT member_id, SUM(points) AS points, SUM(proof_delta) AS proof_count FROM scoped GROUP BY member_id
), departure AS (
  SELECT h.member_id, COALESCE(MAX(CASE WHEN h.running_points != t.points OR h.running_proofs != t.proof_count THEN h.step END),0) AS last_departure
  FROM history h JOIN totals t USING(member_id) GROUP BY h.member_id
), candidates AS (
  SELECT t.member_id, m.nickname, t.points, t.proof_count, MIN(h.created_at) AS reached_at
  FROM totals t JOIN members m USING(member_id) JOIN departure d USING(member_id) JOIN history h USING(member_id)
  WHERE m.status = 'active' AND t.points > 0 AND h.step > d.last_departure
  GROUP BY t.member_id, m.nickname, t.points, t.proof_count
), ranked AS (
  SELECT *, ROW_NUMBER() OVER (ORDER BY points DESC, proof_count DESC, reached_at ASC, member_id ASC) AS rank FROM candidates
)`;
export const LEDGER_CTE = rankingCte(storedScope);
export const CAMPAIGN_LEDGER_CTE = rankingCte(storedScope + `
  UNION ALL
  SELECT t.*,0 AS proof_delta
  FROM leaderboards b JOIN campaigns c ON c.campaign_id=b.campaign_id
  JOIN point_adjustment_campaigns a ON a.campaign_id=c.campaign_id
  JOIN point_transactions t ON t.transaction_id=a.transaction_id
  WHERE b.leaderboard_id=? AND b.type='campaign' AND (b.vote_type IS NULL OR b.vote_type=c.category)`);
// Validate all scoped history, including zero/negative or suspended members.
const INVALID_HISTORY = `running_proofs < 0
  OR typeof(running_points) != 'integer' OR abs(running_points) > 9007199254740991
  OR typeof(running_proofs) != 'integer' OR running_proofs > 9007199254740991
  OR created_at NOT GLOB '????-??-??T??:??:??.???Z'`;
export const INTEGRITY_SQL = `(SELECT COUNT(*) FROM history WHERE ${INVALID_HISTORY})`;

// Read-only equivalent of the snapshot CTE. A final uninterrupted suffix starts
// at the LAST transition into the final (points, proofs) pair. The preceding
// pair is obtained by subtracting this row's deltas, so no departure/history
// self-join is needed. Aggregate rank, timestamp and integrity together before
// joining member profiles so later consumers only read one row per member.
export const liveRankingCte = scope => `WITH scoped AS (${scope}), history AS (
  SELECT *, SUM(points) OVER w AS running_points, SUM(proof_delta) OVER w AS running_proofs,
    SUM(points) OVER (PARTITION BY member_id) AS final_points,
    SUM(proof_delta) OVER (PARTITION BY member_id) AS final_proofs FROM scoped
  WINDOW w AS (PARTITION BY member_id ORDER BY created_at, CASE WHEN category = 'proof_revoked' THEN 1 ELSE 0 END, transaction_id ROWS UNBOUNDED PRECEDING)
), member_totals AS MATERIALIZED (
  SELECT member_id,MAX(final_points) AS points,MAX(final_proofs) AS proof_count,
    MAX(CASE WHEN running_points=final_points AND running_proofs=final_proofs
      AND (running_points-points!=final_points OR running_proofs-proof_delta!=final_proofs)
      THEN created_at END) AS reached_at,
    MAX(created_at) AS last_transaction_at,
    SUM(CASE WHEN ${INVALID_HISTORY} THEN 1 ELSE 0 END) AS integrity_errors
  FROM history GROUP BY member_id
), ranked AS (
  SELECT c.member_id,m.nickname,c.points,c.proof_count,c.reached_at,
    ROW_NUMBER() OVER (ORDER BY c.points DESC,c.proof_count DESC,c.reached_at ASC,c.member_id ASC) AS rank
  FROM member_totals c JOIN members m USING(member_id) WHERE m.status='active' AND c.points>0
)`;
