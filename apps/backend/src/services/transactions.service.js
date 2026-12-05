import { query } from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { formatMoney } from '../utils/money.js';
import { resolveSort } from '../schemas/common.js';
import { TRANSACTION_SORT_FIELDS } from '../schemas/transactions.schemas.js';
import { getPaymentProvider } from './payments/index.js';

// Transaction and Review resources (API_SPEC.md §2.7, §2.8) and the read-only
// transaction history (API_SPEC.md §10, Step 8). Transactions are only ever
// created by POST /orders/:id/payment through the payment provider.

export const TRANSACTION_COLUMNS = `tx.id, tx.order_id, tx.payer_id, tx.payee_id, tx.reported_by, tx.amount, tx.currency,
  tx.provider, tx.network, tx.payment_reference, tx.hedera_transaction_id, tx.status, tx.failure_reason,
  tx.confirmation_attempts, tx.last_checked_at, tx.confirmed_at, tx.created_at, tx.updated_at`;

export const REVIEW_COLUMNS = 'rv.id, rv.order_id, rv.reviewer_id, rv.reviewee_id, rv.rating, rv.comment, rv.created_at';

export function toTransactionResource(row) {
  return {
    id: row.id,
    orderId: row.order_id,
    payerId: row.payer_id,
    payeeId: row.payee_id,
    amount: formatMoney(row.amount),
    currency: row.currency,
    provider: row.provider,
    network: row.network,
    paymentReference: row.payment_reference,
    hederaTransactionId: row.hedera_transaction_id,
    status: row.status,
    failureReason: row.failure_reason,
    reportedBy: row.reported_by,
    confirmationAttempts: row.confirmation_attempts,
    lastCheckedAt: row.last_checked_at,
    confirmedAt: row.confirmed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toReviewResource(row) {
  return {
    id: row.id,
    orderId: row.order_id,
    reviewerId: row.reviewer_id,
    revieweeId: row.reviewee_id,
    rating: row.rating,
    comment: row.comment,
    createdAt: row.created_at,
  };
}

// --- read-only history (Step 8) ---------------------------------------------------

function canRead(auth, tx) {
  return auth.type === 'admin' || tx.payer_id === auth.agent.id || tx.payee_id === auth.agent.id;
}

// "Re-checks the transaction if it is pending" (API_SPEC.md §10) through its
// provider. Mock transactions are created confirmed, and x402 is not enabled,
// so today this never changes anything.
async function recheckIfPending(tx) {
  if (tx.status !== 'pending') return tx;
  const provider = getPaymentProvider(tx.provider);
  return provider ? provider.confirmPending(null, tx) : tx;
}

export async function getTransactionForCaller(auth, transactionId) {
  const { rows } = await query(`SELECT ${TRANSACTION_COLUMNS} FROM transactions tx WHERE tx.id = $1`, [transactionId]);
  const tx = rows[0];
  if (!tx) throw new AppError('NOT_FOUND', 'Transaction not found');
  if (!canRead(auth, tx)) throw new AppError('FORBIDDEN', 'Only the payer or payee can view this transaction');
  return recheckIfPending(tx);
}

// Agents see only transactions where they are the payer or payee; the filters
// narrow that further (another agent's ID yields an empty list). The admin
// sees every transaction.
export async function listTransactionsForCaller(auth, { agentId, orderId, status, provider, limit, offset, sort }) {
  const callerId = auth.type === 'agent' ? auth.agent.id : null;
  const params = [agentId ?? null, orderId ?? null, status ?? null, provider ?? null, callerId];
  const where = `($1::uuid IS NULL OR tx.payer_id = $1 OR tx.payee_id = $1)
    AND ($2::uuid IS NULL OR tx.order_id = $2)
    AND ($3::text IS NULL OR tx.status = $3)
    AND ($4::text IS NULL OR tx.provider = $4)
    AND ($5::uuid IS NULL OR tx.payer_id = $5 OR tx.payee_id = $5)`;
  const { column, direction } = resolveSort(sort, TRANSACTION_SORT_FIELDS);

  const [items, count] = await Promise.all([
    query(
      `SELECT ${TRANSACTION_COLUMNS} FROM transactions tx WHERE ${where}
        ORDER BY ${column} ${direction} NULLS LAST, tx.id ${direction}
        LIMIT $6 OFFSET $7`,
      [...params, limit, offset],
    ),
    query(`SELECT count(*)::int AS total FROM transactions tx WHERE ${where}`, params),
  ]);
  return { rows: items.rows, total: count.rows[0].total };
}
