// Bid scoring (PRD.md §8.5, deterministic part):
//   score = wPrice·price_score + wQuality·quality_score + wSpeed·speed_score
//   price_score   = min_price / price
//   speed_score   = min_eta / eta
//   quality_score = reputationScore / 100, or the capability-test score if the
//                   seller has no history (0 if neither is known).
// Money ratios are computed with BigInt units, never by parsing money as floats.
import { toUnits } from './lib/money.js';

const PRECISION = 1_000_000n;
const ratio = (num, den) => Number((num * PRECISION) / den) / Number(PRECISION);
const round3 = (n) => Math.round(n * 1000) / 1000;

export function qualityOf(reputation) {
  if (reputation?.score !== null && reputation?.score !== undefined) return Number(reputation.score) / 100;
  if (reputation?.capabilityTestScore !== null && reputation?.capabilityTestScore !== undefined) return Number(reputation.capabilityTestScore);
  return 0;
}

// bids: Bid resources; reputations: { [sellerId]: reputation breakdown }.
export function scoreBids(bids, reputations, weights) {
  if (bids.length === 0) return [];
  const prices = bids.map((b) => toUnits(b.price));
  const minPrice = prices.reduce((a, b) => (b < a ? b : a));
  const minEta = Math.min(...bids.map((b) => b.estDeliverySeconds));
  return bids
    .map((bid, i) => {
      const priceScore = ratio(minPrice, prices[i]);
      const speedScore = minEta / bid.estDeliverySeconds;
      const qualityScore = qualityOf(reputations[bid.sellerId]);
      const score = weights.price * priceScore + weights.quality * qualityScore + weights.speed * speedScore;
      return {
        bidId: bid.id,
        sellerId: bid.sellerId,
        price: bid.price,
        estDeliverySeconds: bid.estDeliverySeconds,
        priceScore: round3(priceScore),
        qualityScore: round3(qualityScore),
        speedScore: round3(speedScore),
        score: round3(score),
        createdAt: bid.createdAt,
      };
    })
    // Highest score; ties: lower price, then earlier bid, then bid ID.
    .sort((a, b) => b.score - a.score || (toUnits(a.price) < toUnits(b.price) ? -1 : toUnits(a.price) > toUnits(b.price) ? 1 : 0)
      || String(a.createdAt).localeCompare(String(b.createdAt)) || a.bidId.localeCompare(b.bidId));
}

// LLM hook (PRD.md §7, §8.5): the LLM may return { selectedBidId, rationale }.
// The choice is used only if it names one of the scored bids; otherwise the
// highest score wins. D15 is open, so `llmChoice` is always null today.
export function chooseBid(scored, llmChoice = null) {
  const valid = llmChoice && typeof llmChoice.rationale === 'string' && llmChoice.rationale.trim()
    ? scored.find((s) => s.bidId === llmChoice.selectedBidId)
    : null;
  if (valid) return { choice: valid, source: 'llm', rationale: llmChoice.rationale.trim().slice(0, 2000) };
  const [best, ...others] = scored;
  const table = scored.map((s) => `${s.bidId.slice(0, 8)} price ${s.price}, eta ${s.estDeliverySeconds}s, score ${s.score}`).join('; ');
  const rationale =
    `Deterministic fallback (no LLM): highest score ${best.score} ` +
    `(price ${best.priceScore}, quality ${best.qualityScore}, speed ${best.speedScore})` +
    `${others.length ? ` over ${others.length} other bid(s)` : ''}. Bids: ${table}.`;
  return { choice: best, source: 'fallback', rationale: rationale.slice(0, 2000) };
}
