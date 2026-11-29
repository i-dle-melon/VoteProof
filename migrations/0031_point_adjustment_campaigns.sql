-- Attribute existing ledger entries without inserting or changing any points.
CREATE TABLE point_adjustment_campaigns (
  transaction_id TEXT PRIMARY KEY NOT NULL REFERENCES point_transactions(transaction_id),
  campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id)
);
CREATE INDEX idx_point_adjustment_campaign
  ON point_adjustment_campaigns(campaign_id, transaction_id);

CREATE TRIGGER point_adjustment_campaign_insert BEFORE INSERT ON point_adjustment_campaigns
WHEN NOT EXISTS (
  SELECT 1 FROM point_transactions WHERE transaction_id=NEW.transaction_id AND category='manual_adjustment'
) OR EXISTS (SELECT 1 FROM point_adjustment_campaigns WHERE transaction_id=NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'Invalid adjustment attribution'); END;
CREATE TRIGGER point_adjustment_campaign_no_update BEFORE UPDATE ON point_adjustment_campaigns
BEGIN SELECT RAISE(ABORT, 'Adjustment attribution is immutable'); END;
CREATE TRIGGER point_adjustment_campaign_no_delete BEFORE DELETE ON point_adjustment_campaigns
BEGIN SELECT RAISE(ABORT, 'Adjustment attribution is immutable'); END;

-- The approved legacy MAMA corrections happened on these two UTC dates.
-- Check their count and signed total so an unrelated environment stays empty.
WITH corrections AS MATERIALIZED (
  SELECT transaction_id,points,substr(created_at,1,10) day FROM point_transactions
  WHERE category='manual_adjustment' AND substr(created_at,1,10) IN ('2026-10-31','2026-11-03')
), checked AS (
  SELECT count(*) n,sum(points) net,sum(points>0) additions,
    sum(day='2026-10-31') early_count,
    sum(CASE WHEN day='2026-10-31' THEN points ELSE 0 END) early_net,
    sum(day='2026-10-31' AND points<0) early_deductions,sum(day='2026-11-03' AND points<0) late_deductions
  FROM corrections
)
INSERT INTO point_adjustment_campaigns(transaction_id,campaign_id)
SELECT t.transaction_id,c.campaign_id FROM corrections t,checked a,campaigns c
WHERE c.campaign_id='2026_MAMA_Fans_Choice_2nd' AND a.n=9 AND a.net=-203
  AND a.early_count=6 AND a.early_net=-168
  AND a.additions=1 AND a.early_deductions=5 AND a.late_deductions=3;
