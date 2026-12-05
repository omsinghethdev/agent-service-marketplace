// Builds the deliverable. Statistics come from analysis.js; the narrative is
// written from a template. The LLM narrative (PRD.md §7) is a hook that stays
// on the fallback until open decision D15 picks a provider.
import { computeStats, parseDataset } from './analysis.js';

export const DELIVERABLE_SCHEMA = 'asm.data_analysis.v1';

function regionSummary(region, s, overallMean) {
  const position = s.mean > overallMean ? 'above' : s.mean < overallMean ? 'below' : 'at';
  return `${region}: ${s.count} values, mean ${s.mean} (${position} the overall mean), median ${s.median}, range ${s.min}–${s.max}.`;
}

// Deterministic template narrative (the LLM-unavailable path).
export function templateNarrative(stats) {
  const entries = Object.entries(stats);
  const total = entries.reduce((sum, [, s]) => sum + s.count, 0);
  const overallMean = entries.reduce((sum, [, s]) => sum + s.mean * s.count, 0) / total;
  const ranked = [...entries].sort((a, b) => b[1].mean - a[1].mean || a[0].localeCompare(b[0]));
  const perRegion = Object.fromEntries(entries.map(([region, s]) => [region, regionSummary(region, s, overallMean)]));
  const summary =
    `Analyzed ${total} values across ${entries.length} region(s). ` +
    `Highest mean: ${ranked[0][0]} (${ranked[0][1].mean}); lowest mean: ${ranked.at(-1)[0]} (${ranked.at(-1)[1].mean}).`;
  return { summary, perRegion };
}

export function buildDeliverable({ order, task, sellerId }) {
  const stats = computeStats(parseDataset(task.inputSpec?.dataset));
  const narrative = templateNarrative(stats);
  const content = {
    schema: DELIVERABLE_SCHEMA,
    orderId: order.id,
    taskId: task.id,
    sellerId,
    serviceType: task.serviceType,
    method: 'Per-region count, mean, median, min and max of `value`, computed in code; means and medians rounded to 2 decimals.',
    narrativeSource: 'template',
    summary: narrative.summary,
    results: Object.entries(stats).map(([region, s]) => ({ region, ...s, summary: narrative.perRegion[region] })),
  };
  return `${JSON.stringify(content, null, 2)}\n`;
}
