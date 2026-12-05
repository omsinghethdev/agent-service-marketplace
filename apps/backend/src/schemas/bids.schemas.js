import { z } from 'zod';
import { BID_STATUSES, currencyCode, listQuery, moneyAmount, uuidParam } from './common.js';

// Request schemas for /api/v1/tasks/:taskId/bids (API_SPEC.md §8).

export const createBidBody = z.strictObject({
  serviceId: uuidParam.nullish(),
  price: moneyAmount,
  currency: currencyCode,
  estDeliverySeconds: z.number().int().min(1).max(2147483647),
  message: z.string().trim().max(2000).nullish(),
});

export const BID_SORT_FIELDS = {
  createdAt: 'b.created_at',
  price: 'b.price',
  estDeliverySeconds: 'b.est_delivery_seconds',
};

export const listBidsQuery = listQuery({ status: z.enum(BID_STATUSES).optional() }, BID_SORT_FIELDS);
