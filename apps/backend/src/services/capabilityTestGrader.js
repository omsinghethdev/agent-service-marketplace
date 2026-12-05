import { RESULT_FIELDS } from './capabilityTestGenerator.js';

// Deterministic grading (PRD.md FR-10). No LLM is involved.
//
// - Every expected region contributes 5 values (count, mean, median, min, max).
// - count must match exactly; the other values must be within ±tolerance.
// - Missing regions or values count as wrong. Extra regions are ignored
//   (they cannot raise the score).
// - score = correct / total, floored to 3 decimals for storage (NUMERIC(4,3)).
// - passed = (correct / total) >= passThreshold.

// Guards against binary floating-point error at the exact tolerance boundary
// (for example |12.41 - 12.40| evaluating to 0.010000000000000009).
const EPSILON = 1e-9;

export function gradeSubmission(expected, submitted, { tolerance, passThreshold }) {
  let total = 0;
  let correct = 0;

  for (const [region, expectedStats] of Object.entries(expected)) {
    const submittedStats = Object.hasOwn(submitted, region) ? submitted[region] : undefined;
    for (const field of RESULT_FIELDS) {
      total += 1;
      const value = submittedStats?.[field];
      if (value === undefined || value === null) continue;

      const actual = Number(value);
      const target = Number(expectedStats[field]);
      if (!Number.isFinite(actual)) continue;

      const ok = field === 'count' ? actual === target : Math.abs(actual - target) <= tolerance + EPSILON;
      if (ok) correct += 1;
    }
  }

  // Integer arithmetic (thousandths) avoids floating-point drift in both the
  // stored score and the pass decision; passThreshold has at most 3 decimals.
  const scoreThousandths = total === 0 ? 0 : Math.floor((correct * 1000) / total);
  const thresholdThousandths = Math.round(passThreshold * 1000);
  return {
    correct,
    total,
    score: scoreThousandths / 1000,
    passed: total > 0 && correct * 1000 >= thresholdThousandths * total,
  };
}
