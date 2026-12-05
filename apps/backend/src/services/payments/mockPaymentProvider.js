import { randomUUID } from 'node:crypto';
import { TRANSACTION_COLUMNS } from '../transactions.service.js';

// MockPaymentProvider, backend side (ARCHITECTURE.md §5.1–5.2, PRD.md FR-27).
// SIMULATED settlement: no value moves and nothing touches a blockchain. The
// backend records a `confirmed` transaction in its own ledger straight away,
// with provider and network both "mock". The seller-gate methods
// (createRequirement, verifyProof) and the buyer's `pay` live in the agents.

export const mockPaymentProvider = Object.freeze({
  name: 'mock',

  // Records the settlement for `order` (a locked orders row) inside the
  // caller's transaction. Only the order's buyer may call this (checked by
  // the order service).
  async recordSettlement(client, order, reporterId) {
    const { rows } = await client.query(
      `INSERT INTO transactions AS tx (order_id, payer_id, payee_id, reported_by, amount, currency, provider, network,
                                       payment_reference, status, confirmed_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'mock', 'mock', $7, 'confirmed', now())
       RETURNING ${TRANSACTION_COLUMNS}`,
      [order.id, order.buyer_id, order.seller_id, reporterId, order.agreed_price, order.currency, `mock_${randomUUID()}`],
    );
    return rows[0];
  },

  // Mock transactions are created confirmed, so there is never anything to re-check.
  async confirmPending(_client, transaction) {
    return transaction;
  },
});
