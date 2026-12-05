import { z } from 'zod';
import { ORDER_STATUSES, listQuery, uuidParam } from './common.js';

// Request schemas for /api/v1/orders (API_SPEC.md §9).

export const orderIdParams = z.object({ orderId: uuidParam });

export const createOrderBody = z.strictObject({
  bidId: uuidParam,
  selectionRationale: z.string().trim().max(2000).nullish(),
});

// POST /orders/:id/start takes no body.
export const startOrderBody = z.strictObject({});

const httpUrl = z.url({ protocol: /^https?$/ }).max(2048);

export const deliverOrderBody = z.strictObject({
  deliverableUrl: httpUrl,
  deliverableHash: z.string().regex(/^sha256:[0-9a-f]{64}$/, 'must be "sha256:" followed by 64 lower-case hex characters'),
});

// Mock (P0) takes no other field. x402 (P1) carries a settlement report whose
// shape is pending validation, so it is accepted loosely and answered with 503.
export const paymentBody = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('mock') }),
  z.looseObject({ provider: z.literal('x402') }),
]);

const CHECK_NAMES = ['hashMatches', 'formatValid', 'requiredFieldsPresent'];

export const verificationBody = z
  .strictObject({
    passed: z.boolean(),
    checks: z.strictObject({
      hashMatches: z.boolean(),
      formatValid: z.boolean(),
      requiredFieldsPresent: z.boolean(),
    }),
    rating: z.number().int().min(1).max(5),
    comment: z.string().trim().max(2000).nullish(),
  })
  .refine((body) => body.passed === CHECK_NAMES.every((name) => body.checks[name]), {
    path: ['passed'],
    message: 'must be true exactly when all checks are true',
  });

export const ORDER_SORT_FIELDS = {
  createdAt: 'o.created_at',
  updatedAt: 'o.updated_at',
};

export const listOrdersQuery = listQuery(
  {
    buyerId: uuidParam.optional(),
    sellerId: uuidParam.optional(),
    status: z.enum(ORDER_STATUSES).optional(),
  },
  ORDER_SORT_FIELDS,
);
