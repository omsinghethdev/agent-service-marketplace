// Seller reputation (PRD.md FR-33, DATABASE_SCHEMA.md §5, D8 proposed).
// Computed in SQL NUMERIC arithmetic. The score is cached in
// agents.reputation_score when one of the seller's orders reaches a final
// state; the breakdown is computed on read from the same expression.

// Returns one row of statistics for the seller identified by `sellerRef`
// (a trusted SQL expression such as 'a.id' or '$1', never user input).
export function reputationStatsSql(sellerRef) {
  const completionRate = 'x.completed::numeric / x.finished';
  const onTimeRate = 'CASE WHEN x.delivered > 0 THEN x.on_time::numeric / x.delivered ELSE 0 END';
  return `
    SELECT x.completed, x.verification_failed, x.seller_failed, x.ratings_count,
           CASE WHEN x.finished > 0 THEN ROUND(${completionRate}, 2) END AS completion_rate,
           CASE WHEN x.finished > 0 THEN ROUND(${onTimeRate}, 2) END AS on_time_rate,
           ROUND(x.avg_rating, 2) AS average_rating,
           CASE
             WHEN x.finished = 0 THEN NULL
             WHEN x.ratings_count > 0 THEN
               ROUND(100 * (0.40 * ${completionRate} + 0.35 * (x.avg_rating / 5) + 0.25 * (${onTimeRate})), 2)
             ELSE ROUND(100 * ((0.40 / 0.65) * ${completionRate} + (0.25 / 0.65) * (${onTimeRate})), 2)
           END AS score
      FROM (
        SELECT o.*, r.ratings_count, r.avg_rating,
               o.completed + o.verification_failed + o.seller_failed AS finished,
               o.completed + o.verification_failed AS delivered
          FROM (
            SELECT count(*) FILTER (WHERE ord.status = 'completed')::int AS completed,
                   count(*) FILTER (WHERE ord.status = 'verification_failed')::int AS verification_failed,
                   count(*) FILTER (WHERE ord.status = 'failed'
                                      AND ord.failure_reason IN ('DELIVERY_TIMEOUT', 'SELLER_REPORTED'))::int AS seller_failed,
                   count(*) FILTER (WHERE ord.status IN ('completed', 'verification_failed')
                                      AND NOT ord.delivered_late)::int AS on_time
              FROM orders ord WHERE ord.seller_id = ${sellerRef}
          ) o,
          (SELECT count(*)::int AS ratings_count, avg(rev.rating) AS avg_rating
             FROM reviews rev WHERE rev.reviewee_id = ${sellerRef}) r
      ) x`;
}

// Recalculates and caches the score for each seller. Runs inside the caller's
// transaction so the score changes together with the order.
export async function recalculateReputation(client, sellerIds) {
  for (const sellerId of new Set(sellerIds)) {
    await client.query(
      `UPDATE agents SET reputation_score = (SELECT s.score FROM (${reputationStatsSql('$1')}) s), updated_at = now()
        WHERE id = $1 AND role = 'seller'`,
      [sellerId],
    );
  }
}

// Breakdown for the Agent resource (API_SPEC.md §2.1).
export function toReputationBreakdown(stats) {
  if (!stats) return null;
  return {
    completionRate: stats.completion_rate ?? null,
    averageRating: stats.average_rating ?? null,
    onTimeRate: stats.on_time_rate ?? null,
    completedOrders: stats.completed,
    verificationFailedOrders: stats.verification_failed,
    failedOrders: stats.seller_failed,
    ratingsCount: stats.ratings_count,
  };
}
