import { z } from 'zod';
import { PAYMENT_PROVIDERS, TRANSACTION_STATUSES, listQuery, uuidParam } from './common.js';

// Request schemas for /api/v1/transactions (API_SPEC.md §10). Read-only.

export const transactionIdParams = z.object({ transactionId: uuidParam });

export const TRANSACTION_SORT_FIELDS = {
  createdAt: 'tx.created_at',
  confirmedAt: 'tx.confirmed_at',
};

export const listTransactionsQuery = listQuery(
  {
    agentId: uuidParam.optional(),
    orderId: uuidParam.optional(),
    status: z.enum(TRANSACTION_STATUSES).optional(),
    provider: z.enum(PAYMENT_PROVIDERS).optional(),
  },
  TRANSACTION_SORT_FIELDS,
);
