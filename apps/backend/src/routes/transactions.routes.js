import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { authenticate, requireAuth } from '../middleware/auth.js';
import { listTransactionsQuery, transactionIdParams } from '../schemas/transactions.schemas.js';
import * as transactions from '../controllers/transactions.controller.js';

// Read-only transaction history (API_SPEC.md §10). Never public: an agent sees
// its own transactions (payer or payee); the admin sees all. There are no
// write routes; transactions are created only by POST /orders/:id/payment.
export const transactionsRouter = Router();

transactionsRouter.use(authenticate);

transactionsRouter.get('/', requireAuth, validate({ query: listTransactionsQuery }), transactions.list);
transactionsRouter.get('/:transactionId', requireAuth, validate({ params: transactionIdParams }), transactions.getById);
