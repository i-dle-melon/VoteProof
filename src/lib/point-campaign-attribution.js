// Keep existing reads available while a Worker and the additive D1 migration
// are being released separately. A campaign-attributed write never falls back.
export async function withPointCampaigns(read) {
  try {
    return await read(true);
  } catch (error) {
    if (!/no such table:\s*(?:main\.)?point_adjustment_campaigns\b/i.test(String(error))) throw error;
    return read(false);
  }
}

export const pointCampaignId = enabled => enabled
  ? "COALESCE(t.campaign_id, (SELECT a.campaign_id FROM point_adjustment_campaigns a WHERE a.transaction_id=t.transaction_id))"
  : "t.campaign_id";

export const campaignAdjustmentPoints = campaignId => `(SELECT COALESCE(SUM(t.points),0)
  FROM point_adjustment_campaigns a JOIN point_transactions t USING(transaction_id)
  WHERE a.campaign_id=${campaignId} AND t.member_id=?)`;

export const pointCampaignsInstalled = async db => Boolean(await db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='point_adjustment_campaigns'"
).first());
