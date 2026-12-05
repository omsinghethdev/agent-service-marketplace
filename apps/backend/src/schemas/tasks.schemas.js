import { z } from 'zod';
import { SERVICE_TYPES, TASK_STATUSES, currencyCode, listQuery, moneyAmount, uuidParam } from './common.js';

// Request schemas for /api/v1/tasks (API_SPEC.md §7).

const deadline = z.iso.datetime({ offset: true });

// Free-form JSON object; the documented keys are type-checked when present.
const inputSpec = z.looseObject({
  sources: z.array(z.url({ protocol: /^https?$/ })).max(50).optional(),
  outputFormat: z.string().trim().min(1).max(50).optional(),
  requiredFields: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
});

export const taskIdParams = z.object({ taskId: uuidParam });

export const createTaskBody = z.strictObject({
  clientReference: z.string().trim().min(1).max(100).optional(),
  serviceType: z.enum(SERVICE_TYPES),
  title: z.string().trim().min(1).max(150),
  description: z.string().trim().max(5000).nullish(),
  inputSpec: inputSpec.optional(),
  maxBudget: moneyAmount,
  currency: currencyCode,
  biddingDeadline: deadline,
  awardDeadline: deadline.optional(),
  deliveryDeadline: deadline,
});

export const TASK_SORT_FIELDS = {
  createdAt: 't.created_at',
  biddingDeadline: 't.bidding_deadline',
};

export const listTasksQuery = listQuery(
  {
    status: z.enum(TASK_STATUSES).optional(),
    serviceType: z.enum(SERVICE_TYPES).optional(),
    buyerId: uuidParam.optional(),
  },
  TASK_SORT_FIELDS,
);
