import { env } from '../config/env.js';
import { pool, query, withTransaction } from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { formatMoney } from '../utils/money.js';
import { resolveSort } from '../schemas/common.js';
import { ORDER_SORT_FIELDS } from '../schemas/orders.schemas.js';
import { applyTaskTransitions } from './tasks.service.js';
import { recalculateReputation } from './reputation.service.js';
import { getPaymentProvider } from './payments/index.js';
import {
  REVIEW_COLUMNS,
  TRANSACTION_COLUMNS,
  toReviewResource,
  toTransactionResource,
} from './transactions.service.js';

// Orders (PRD.md FR-24–FR-31, §10.4; API_SPEC.md §9; D20: pay on retrieval).
// The backend records the order lifecycle and settles mock payments. The
// HTTP 402 payment gate and the deliverable itself live on the seller agent
// (ARCHITECTURE.md §5.3); the backend never sees the deliverable content.

const ORDER_COLUMNS = `o.id, o.task_id, o.bid_id, o.buyer_id, o.seller_id, o.agreed_price, o.currency, o.status,
  o.selection_rationale, o.delivery_due_at, o.delivery_grace_until, o.started_at, o.deliverable_url,
  o.deliverable_hash, o.delivered_at, o.delivered_late, o.payment_due_at, o.paid_at, o.verification_due_at,
  o.verification_passed, o.verification_details, o.verified_at, o.auto_completed, o.completed_at,
  o.failure_reason, o.failed_at, o.cancelled_at, o.created_at, o.updated_at`;

// Time checks evaluated by the database clock while the row is locked.
const LOCKED_ORDER_SQL = `
  SELECT ${ORDER_COLUMNS},
         (o.delivery_grace_until <= now()) AS grace_passed,
         (o.payment_due_at <= now()) AS payment_window_closed,
         (o.verification_due_at <= now()) AS verification_window_closed
    FROM orders o WHERE o.id = $1 FOR UPDATE`;

const log = (message) => {
  if (env.NODE_ENV !== 'test') console.log(message);
};

export function toOrderResource(row, { transactions, review } = {}) {
  const resource = {
    id: row.id,
    taskId: row.task_id,
    bidId: row.bid_id,
    buyerId: row.buyer_id,
    sellerId: row.seller_id,
    agreedPrice: formatMoney(row.agreed_price),
    currency: row.currency,
    status: row.status,
    selectionRationale: row.selection_rationale,
    deliveryDueAt: row.delivery_due_at,
    deliveryGraceUntil: row.delivery_grace_until,
    startedAt: row.started_at,
    deliverableUrl: row.deliverable_url,
    deliverableHash: row.deliverable_hash,
    deliveredAt: row.delivered_at,
    deliveredLate: row.delivered_late,
    paymentDueAt: row.payment_due_at,
    paidAt: row.paid_at,
    verificationDueAt: row.verification_due_at,
    verificationPassed: row.verification_passed,
    verificationDetails: row.verification_details,
    verifiedAt: row.verified_at,
    autoCompleted: row.auto_completed,
    completedAt: row.completed_at,
    failureReason: row.failure_reason,
    failedAt: row.failed_at,
    cancelledAt: row.cancelled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  // ◊ fields: only when one order is fetched by ID (API_SPEC.md §2.6).
  if (transactions !== undefined) resource.transactions = transactions.map(toTransactionResource);
  if (review !== undefined) resource.review = review ? toReviewResource(review) : null;
  return resource;
}

// --- time-based transitions (ARCHITECTURE.md §9) ------------------------------

const DELIVERY_TIMEOUT_SQL = `
  UPDATE orders SET status = 'failed', failure_reason = 'DELIVERY_TIMEOUT', failed_at = now(), updated_at = now()
   WHERE status IN ('created', 'in_progress') AND delivery_grace_until <= now() AND ($1::uuid IS NULL OR id = $1)
  RETURNING id, seller_id`;

// Never fires while a settlement is pending or confirmed (ARCHITECTURE.md §6.4).
const PAYMENT_TIMEOUT_SQL = `
  UPDATE orders o SET status = 'cancelled', failure_reason = 'PAYMENT_TIMEOUT', cancelled_at = now(), updated_at = now()
   WHERE o.status = 'delivered' AND o.payment_due_at <= now() AND ($1::uuid IS NULL OR o.id = $1)
     AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.order_id = o.id AND t.status IN ('pending', 'confirmed'))
  RETURNING o.id, o.seller_id`;

const AUTO_COMPLETE_SQL = `
  UPDATE orders SET status = 'completed', auto_completed = true, completed_at = now(), updated_at = now()
   WHERE status = 'paid' AND verification_due_at <= now() AND ($1::uuid IS NULL OR id = $1)
  RETURNING id, seller_id`;

// Serialises whole-table runs (sweep and list reads) so two bulk updates never
// lock the same orders in different orders.
const GLOBAL_ORDER_TRANSITIONS_LOCK = 7_000_001;

// Applies due order transitions for one order (`orderId`) or all orders, and
// recalculates the reputation of every seller whose order reached a final state.
export async function applyOrderTransitions(orderId = null) {
  return withTransaction(async (client) => {
    if (orderId === null) await client.query('SELECT pg_advisory_xact_lock($1)', [GLOBAL_ORDER_TRANSITIONS_LOCK]);
    const failed = (await client.query(DELIVERY_TIMEOUT_SQL, [orderId])).rows;
    const cancelled = (await client.query(PAYMENT_TIMEOUT_SQL, [orderId])).rows;
    const completed = (await client.query(AUTO_COMPLETE_SQL, [orderId])).rows;
    const sellerIds = [...failed, ...completed].map((row) => row.seller_id).sort();
    await recalculateReputation(client, sellerIds);

    for (const row of failed) log(`[order] ${row.id} -> failed (DELIVERY_TIMEOUT)`);
    for (const row of cancelled) log(`[order] ${row.id} delivered -> cancelled (PAYMENT_TIMEOUT)`);
    for (const row of completed) log(`[order] ${row.id} paid -> completed (auto-completed)`);
    return {
      failed: failed.map((row) => row.id),
      cancelled: cancelled.map((row) => row.id),
      completed: completed.map((row) => row.id),
    };
  });
}

// --- helpers --------------------------------------------------------------------

async function lockOrder(client, orderId) {
  const { rows } = await client.query(LOCKED_ORDER_SQL, [orderId]);
  if (!rows[0]) throw new AppError('NOT_FOUND', 'Order not found');
  return rows[0];
}

function invalidTransition(order, message) {
  return new AppError('INVALID_STATE_TRANSITION', message, { status: order.status });
}

function deliveryWindowClosed(order) {
  return (
    (['created', 'in_progress'].includes(order.status) && order.grace_passed) ||
    (order.status === 'failed' && order.failure_reason === 'DELIVERY_TIMEOUT')
  );
}

function requireParty(order, agentId, party) {
  const ownerId = party === 'buyer' ? order.buyer_id : order.seller_id;
  if (ownerId !== agentId) throw new AppError('FORBIDDEN', `Only the order's ${party} can perform this action`);
}

// --- POST /orders: accept a bid ---------------------------------------------------

// Check order: bid exists (404) → caller is the task's buyer (403) → an order
// already exists for the task (same bid + same rationale 200; same bid,
// different rationale 409 DUPLICATE_RESOURCE; another bid 409
// INVALID_STATE_TRANSITION) → bidding still open (409 BIDDING_STILL_OPEN) →
// award window over (409 AWARD_WINDOW_CLOSED) → bid pending (409).
export async function createOrder(buyerId, { bidId, selectionRationale }) {
  const rationale = selectionRationale ?? null;
  const { rows: bidRows } = await query('SELECT task_id FROM bids WHERE id = $1', [bidId]);
  if (!bidRows[0]) throw new AppError('NOT_FOUND', 'Bid not found');
  const taskId = bidRows[0].task_id;
  await applyTaskTransitions(pool, taskId);

  return withTransaction(async (client) => {
    const { rows: taskRows } = await client.query(
      `SELECT id, buyer_id, status, delivery_deadline,
              (bidding_deadline <= now()) AS bidding_ended, (award_deadline <= now()) AS award_ended
         FROM tasks WHERE id = $1 FOR UPDATE`,
      [taskId],
    );
    const task = taskRows[0];
    if (task.buyer_id !== buyerId) throw new AppError('FORBIDDEN', "Only the task's buyer can accept its bids");

    const { rows: existingRows } = await client.query(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.task_id = $1`, [
      taskId,
    ]);
    const existing = existingRows[0];
    if (existing) {
      if (existing.bid_id !== bidId) {
        throw new AppError('INVALID_STATE_TRANSITION', 'This task has already been awarded to another bid', {
          taskStatus: task.status,
        });
      }
      if ((existing.selection_rationale ?? null) !== rationale) {
        throw new AppError('DUPLICATE_RESOURCE', 'An order for this bid already exists with a different selectionRationale', {
          orderId: existing.id,
        });
      }
      return { order: existing, created: false };
    }

    const stillOpen = task.status === 'open' && !task.bidding_ended;
    if (stillOpen) {
      throw new AppError('BIDDING_STILL_OPEN', 'Bids can be accepted only after bidding closes', { taskStatus: task.status });
    }
    const awardable = ['open', 'bidding_closed'].includes(task.status);
    if (task.status === 'expired' || (awardable && task.award_ended)) {
      throw new AppError('AWARD_WINDOW_CLOSED', 'The award window for this task has closed', { taskStatus: 'expired' });
    }
    if (!awardable) throw new AppError('INVALID_STATE_TRANSITION', 'This task cannot be awarded', { taskStatus: task.status });

    const { rows: bids } = await client.query(
      'SELECT id, seller_id, price, currency, est_delivery_seconds, status FROM bids WHERE task_id = $1 ORDER BY id FOR UPDATE',
      [taskId],
    );
    const bid = bids.find((row) => row.id === bidId);
    if (bid.status !== 'pending') {
      throw new AppError('INVALID_STATE_TRANSITION', 'Only pending bids can be accepted', { bidStatus: bid.status });
    }

    await client.query(
      `UPDATE bids SET status = CASE WHEN id = $2 THEN 'accepted' ELSE 'rejected' END, updated_at = now()
        WHERE task_id = $1 AND status = 'pending'`,
      [taskId, bidId],
    );
    await client.query(`UPDATE tasks SET status = 'awarded', updated_at = now() WHERE id = $1`, [taskId]);
    const { rows } = await client.query(
      `INSERT INTO orders AS o (task_id, bid_id, buyer_id, seller_id, agreed_price, currency, selection_rationale,
                                delivery_due_at, delivery_grace_until)
       SELECT $1, $2, $3, $4, $5, $6, $7, d.due, d.due + make_interval(secs => $8)
         FROM (SELECT LEAST($9::timestamptz, now() + make_interval(secs => $10)) AS due) d
       RETURNING ${ORDER_COLUMNS}`,
      [
        taskId,
        bidId,
        buyerId,
        bid.seller_id,
        bid.price,
        bid.currency,
        rationale,
        env.ORDER_DELIVERY_GRACE_SECONDS,
        task.delivery_deadline,
        bid.est_delivery_seconds,
      ],
    );
    log(`[order] ${rows[0].id} created (bid ${bidId} accepted, task ${taskId} awarded)`);
    return { order: rows[0], created: true };
  });
}

// --- seller: start and deliver --------------------------------------------------

export async function startOrder(sellerId, orderId) {
  await applyOrderTransitions(orderId);
  return withTransaction(async (client) => {
    const order = await lockOrder(client, orderId);
    requireParty(order, sellerId, 'seller');
    if (order.status === 'in_progress') return order; // safe retry
    if (deliveryWindowClosed(order)) {
      throw new AppError('DELIVERY_WINDOW_CLOSED', 'The delivery window for this order has closed', {
        deliveryGraceUntil: order.delivery_grace_until,
      });
    }
    if (order.status !== 'created') throw invalidTransition(order, 'Only created orders can be started');

    const { rows } = await client.query(
      `UPDATE orders o SET status = 'in_progress', started_at = now(), updated_at = now()
        WHERE o.id = $1 AND o.status = 'created' RETURNING ${ORDER_COLUMNS}`,
      [orderId],
    );
    log(`[order] ${orderId} created -> in_progress`);
    return rows[0];
  });
}

function sameOrigin(url, endpointUrl) {
  try {
    return Boolean(endpointUrl) && new URL(url).origin === new URL(endpointUrl).origin;
  } catch {
    return false;
  }
}

// The deliverable's hash is committed here, before payment, and never changes.
export async function deliverOrder(seller, orderId, { deliverableUrl, deliverableHash }) {
  await applyOrderTransitions(orderId);
  return withTransaction(async (client) => {
    const order = await lockOrder(client, orderId);
    requireParty(order, seller.id, 'seller');

    if (order.deliverable_hash !== null) {
      if (order.deliverable_url === deliverableUrl && order.deliverable_hash === deliverableHash) return order; // safe retry
      throw invalidTransition(order, 'The order was already delivered with a different deliverable URL or hash');
    }
    if (deliveryWindowClosed(order)) {
      throw new AppError('DELIVERY_WINDOW_CLOSED', 'The delivery window for this order has closed', {
        deliveryGraceUntil: order.delivery_grace_until,
      });
    }
    if (order.status !== 'in_progress') throw invalidTransition(order, 'Only in_progress orders can be delivered');
    if (!sameOrigin(deliverableUrl, seller.endpoint_url)) {
      throw new AppError('VALIDATION_ERROR', 'Request validation failed', {
        issues: [
          {
            location: 'body',
            path: 'deliverableUrl',
            message: "must be on the seller's endpointUrl (same scheme, host and port)",
            code: 'invalid_deliverable_url',
          },
        ],
      });
    }

    const { rows } = await client.query(
      `UPDATE orders o SET status = 'delivered', deliverable_url = $2, deliverable_hash = $3, delivered_at = now(),
              delivered_late = (now() > o.delivery_due_at), payment_due_at = now() + make_interval(secs => $4),
              updated_at = now()
        WHERE o.id = $1 AND o.status = 'in_progress' RETURNING ${ORDER_COLUMNS}`,
      [orderId, deliverableUrl, deliverableHash, env.ORDER_PAYMENT_WINDOW_SECONDS],
    );
    log(`[order] ${orderId} in_progress -> delivered${rows[0].delivered_late ? ' (late)' : ''}`);
    return rows[0];
  });
}

// --- buyer: payment (mock) --------------------------------------------------------

// POST /orders/:id/payment. Pay on retrieval (D20): allowed only while the
// order is `delivered` and before paymentDueAt. A retry returns the existing
// confirmed transaction and never creates a second one.
export async function payOrder(buyerId, orderId, { provider: reported }) {
  if (reported !== env.PAYMENT_PROVIDER) {
    if (!getPaymentProvider(reported)) {
      throw new AppError('PAYMENT_PROVIDER_UNAVAILABLE', `The ${reported} payment provider is not enabled`, {
        paymentProvider: env.PAYMENT_PROVIDER,
      });
    }
    throw new AppError('PAYMENT_PROVIDER_MISMATCH', "The reported provider differs from the backend's PAYMENT_PROVIDER", {
      paymentProvider: env.PAYMENT_PROVIDER,
    });
  }
  const provider = getPaymentProvider(env.PAYMENT_PROVIDER);

  await applyOrderTransitions(orderId);
  return withTransaction(async (client) => {
    const order = await lockOrder(client, orderId);
    // Mock mode: only the order's buyer can settle (payer binding, ARCHITECTURE.md §5.3).
    requireParty(order, buyerId, 'buyer');

    const { rows: live } = await client.query(
      `SELECT ${TRANSACTION_COLUMNS} FROM transactions tx
        WHERE tx.order_id = $1 AND tx.status IN ('pending', 'confirmed')`,
      [orderId],
    );
    if (live[0]) return { order, transaction: live[0], created: false }; // safe retry, never a second charge

    if (order.status !== 'delivered' || order.payment_window_closed) {
      throw invalidTransition(order, 'Payment is possible only while the order is delivered and unpaid');
    }

    const transaction = await provider.recordSettlement(client, order, buyerId);
    const { rows } = await client.query(
      `UPDATE orders o SET status = 'paid', paid_at = now(), verification_due_at = now() + make_interval(secs => $2),
              updated_at = now()
        WHERE o.id = $1 AND o.status = 'delivered' RETURNING ${ORDER_COLUMNS}`,
      [orderId, env.ORDER_VERIFICATION_WINDOW_SECONDS],
    );
    log(`[order] ${orderId} delivered -> paid (mock settlement ${transaction.payment_reference}, no value moved)`);
    return { order: rows[0], transaction, created: true };
  });
}

// --- buyer: verification and review -------------------------------------------------

const CHECK_NAMES = ['hashMatches', 'formatValid', 'requiredFieldsPresent'];

function sameVerification(order, review, body) {
  return (
    order.verification_passed === body.passed &&
    CHECK_NAMES.every((name) => order.verification_details?.[name] === body.checks[name]) &&
    review?.rating === body.rating &&
    (review?.comment ?? null) === (body.comment ?? null)
  );
}

export async function verifyOrder(buyerId, orderId, body) {
  await applyOrderTransitions(orderId);
  return withTransaction(async (client) => {
    const order = await lockOrder(client, orderId);
    requireParty(order, buyerId, 'buyer');

    if (order.verified_at !== null) {
      const { rows } = await client.query(`SELECT ${REVIEW_COLUMNS} FROM reviews rv WHERE rv.order_id = $1`, [orderId]);
      if (sameVerification(order, rows[0], body)) return { order, review: rows[0] }; // safe retry
      throw invalidTransition(order, 'The order was already verified with a different result');
    }
    if (order.status !== 'paid' || order.verification_window_closed) {
      throw invalidTransition(order, 'Only paid orders can be verified, before verificationDueAt');
    }

    const status = body.passed ? 'completed' : 'verification_failed';
    const checks = Object.fromEntries(CHECK_NAMES.map((name) => [name, body.checks[name]]));
    const { rows } = await client.query(
      `UPDATE orders o SET status = $2, verification_passed = $3, verification_details = $4, verified_at = now(),
              completed_at = now(), updated_at = now()
        WHERE o.id = $1 AND o.status = 'paid' RETURNING ${ORDER_COLUMNS}`,
      [orderId, status, body.passed, checks],
    );
    const { rows: reviewRows } = await client.query(
      `INSERT INTO reviews AS rv (order_id, reviewer_id, reviewee_id, rating, comment)
       VALUES ($1, $2, $3, $4, $5) RETURNING ${REVIEW_COLUMNS}`,
      [orderId, buyerId, order.seller_id, body.rating, body.comment ?? null],
    );
    await recalculateReputation(client, [order.seller_id]);
    log(`[order] ${orderId} paid -> ${status} (rating ${body.rating})`);
    return { order: rows[0], review: reviewRows[0] };
  });
}

// --- reads ------------------------------------------------------------------------

function canRead(auth, order) {
  return auth.type === 'admin' || order.buyer_id === auth.agent.id || order.seller_id === auth.agent.id;
}

export async function getOrderForCaller(auth, orderId) {
  await applyOrderTransitions(orderId);
  const { rows } = await query(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id = $1`, [orderId]);
  const order = rows[0];
  if (!order) throw new AppError('NOT_FOUND', 'Order not found');
  if (!canRead(auth, order)) throw new AppError('FORBIDDEN', "Only the order's buyer or seller can view it");

  const [transactions, reviews] = await Promise.all([
    query(`SELECT ${TRANSACTION_COLUMNS} FROM transactions tx WHERE tx.order_id = $1 ORDER BY tx.created_at, tx.id`, [
      orderId,
    ]),
    query(`SELECT ${REVIEW_COLUMNS} FROM reviews rv WHERE rv.order_id = $1`, [orderId]),
  ]);
  return { order, transactions: transactions.rows, review: reviews.rows[0] ?? null };
}

// Agents see only orders where they are the buyer or the seller; the filters
// narrow that further. The admin sees every order.
export async function listOrdersForCaller(auth, { buyerId, sellerId, status, limit, offset, sort }) {
  await applyOrderTransitions();
  const callerId = auth.type === 'agent' ? auth.agent.id : null;
  const params = [buyerId ?? null, sellerId ?? null, status ?? null, callerId];
  const where = `($1::uuid IS NULL OR o.buyer_id = $1)
    AND ($2::uuid IS NULL OR o.seller_id = $2)
    AND ($3::text IS NULL OR o.status = $3)
    AND ($4::uuid IS NULL OR o.buyer_id = $4 OR o.seller_id = $4)`;
  const { column, direction } = resolveSort(sort, ORDER_SORT_FIELDS);

  const [items, count] = await Promise.all([
    query(
      `SELECT ${ORDER_COLUMNS} FROM orders o WHERE ${where}
        ORDER BY ${column} ${direction}, o.id ${direction}
        LIMIT $5 OFFSET $6`,
      [...params, limit, offset],
    ),
    query(`SELECT count(*)::int AS total FROM orders o WHERE ${where}`, params),
  ]);
  return { rows: items.rows, total: count.rows[0].total };
}
