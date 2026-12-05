// Rule-based bid decision (PRD.md FR-16, ARCHITECTURE.md §3.3): service type,
// currency, minimum price, deadline feasibility and whether the task can be
// executed at all. Pricing: price = max(MIN_PRICE, maxBudget × PRICE_FACTOR),
// never above maxBudget, rounded to cents. No floats for money.
import { DatasetError, parseDataset, RESULT_FIELDS } from './analysis.js';
import { compareUnits, floorToCents, fromUnits, isMoney, multiplyByRatio, roundToCents, toUnits } from './lib/money.js';

const BIDDING_MARGIN_MS = 1000; // don't bid in the last second before biddingDeadline

export function priceFor(maxBudget, { minPrice, priceFactor }) {
  const budget = floorToCents(toUnits(maxBudget));
  const min = roundToCents(toUnits(minPrice));
  if (compareUnits(budget, min) < 0) return null;
  let price = roundToCents(multiplyByRatio(budget, priceFactor));
  if (compareUnits(price, min) < 0) price = min;
  if (compareUnits(price, budget) > 0) price = budget;
  return fromUnits(price);
}

export function evaluateTask(task, config, now = Date.now()) {
  const skip = (reason) => ({ bid: false, reason });
  if (task.status !== 'open') return skip(`task is ${task.status}`);
  if (!config.serviceTypes.includes(task.serviceType)) return skip(`service type ${task.serviceType} not offered`);
  if (task.currency !== config.currency) return skip(`currency ${task.currency} not accepted`);
  if (!isMoney(task.maxBudget)) return skip('invalid maxBudget');

  const biddingDeadline = Date.parse(task.biddingDeadline);
  const deliveryDeadline = Date.parse(task.deliveryDeadline);
  if (!(biddingDeadline - now > BIDDING_MARGIN_MS)) return skip('bidding closes too soon');
  // The order can be created as soon as bidding closes; we must be able to
  // finish before the delivery deadline from that point.
  if (biddingDeadline + config.baseDeliverySeconds * 1000 > deliveryDeadline) return skip('delivery deadline not feasible');

  const spec = task.inputSpec ?? {};
  if (spec.outputFormat !== undefined && String(spec.outputFormat).toLowerCase() !== 'json') return skip(`output format ${spec.outputFormat} not supported`);
  const missing = (spec.requiredFields ?? []).filter((f) => !RESULT_FIELDS.includes(f));
  if (missing.length) return skip(`cannot produce required fields: ${missing.join(', ')}`);
  try {
    parseDataset(spec.dataset);
  } catch (err) {
    if (err instanceof DatasetError) return skip(`dataset unusable: ${err.message}`);
    throw err;
  }

  const price = priceFor(task.maxBudget, config);
  if (price === null) return skip(`budget ${task.maxBudget} below minimum price ${config.minPrice}`);
  return { bid: true, price, estDeliverySeconds: config.baseDeliverySeconds };
}
