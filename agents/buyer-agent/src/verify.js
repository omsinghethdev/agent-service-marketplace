// Deliverable verification (PRD.md FR-30, CLAUDE.md §7): SHA-256 matches the
// hash the seller committed before payment, the content parses as the expected
// format, and every result row has the task's required fields. Computed in code.
import { createHash } from 'node:crypto';

export const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

export function verifyDeliverable(bytes, order, task) {
  const hashMatches = sha256(bytes) === order.deliverableHash;
  let parsed = null;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    // formatValid stays false
  }
  const rows = parsed?.results;
  const formatValid = Boolean(parsed) && typeof parsed === 'object' && Array.isArray(rows) && rows.length > 0 &&
    rows.every((r) => r && typeof r === 'object') && parsed.orderId === order.id;
  const required = task.inputSpec?.requiredFields ?? [];
  const requiredFieldsPresent = formatValid && rows.every((r) => required.every((f) => r[f] !== undefined && r[f] !== null));
  const checks = { hashMatches, formatValid, requiredFieldsPresent };
  const passed = hashMatches && formatValid && requiredFieldsPresent;
  // Rating rule: 5 on time, 4 if delivered late, 1 if verification failed.
  const rating = passed ? (order.deliveredLate ? 4 : 5) : 1;
  return { passed, checks, rating, regions: formatValid ? rows.length : 0 };
}
