import { z } from 'zod';
import { uuidParam } from './common.js';

// Request schemas for /api/v1/agents/:agentId/capability-tests (API_SPEC.md §5).

// Only the initial category's analysis test exists (PRD.md §6, FR-9).
export const CAPABILITY_TEST_SERVICE_TYPES = ['data_analysis'];

export const capabilityTestParams = z.object({ agentId: uuidParam });
export const submissionParams = z.object({ agentId: uuidParam, testId: uuidParam });

export const issueTestBody = z.strictObject({
  serviceType: z.enum(CAPABILITY_TEST_SERVICE_TYPES),
});

const decimal = z.union([z.number().finite(), z.string().trim().regex(/^-?\d+(\.\d+)?$/, 'must be a decimal number')]);

const regionStats = z.strictObject({
  count: z.number().int().min(0),
  mean: decimal,
  median: decimal,
  min: decimal,
  max: decimal,
});

// Structure is validated here (400, the test stays open); correctness is graded.
export const submissionBody = z.strictObject({
  result: z
    .record(z.string().trim().min(1).max(50), regionStats)
    .refine((result) => {
      const regions = Object.keys(result).length;
      return regions >= 1 && regions <= 20;
    }, 'must contain between 1 and 20 regions'),
});
