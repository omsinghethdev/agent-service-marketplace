import { env } from '../config/env.js';
import { pool, query, withTransaction } from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { isUniqueViolation } from '../utils/dbErrors.js';
import { canonicalMoney, compareMoney, formatMoney } from '../utils/money.js';
import { resolveSort } from '../schemas/common.js';
import { BID_SORT_FIELDS } from '../schemas/bids.schemas.js';
import { applyTaskTransitions } from './tasks.service.js';
import { formatCapabilityTestScore } from './agents.service.js';

// Sealed bids on tasks (PRD.md FR-16–FR-19, §10.3; API_SPEC.md §8).
// Accepting a bid happens through POST /orders (Step 7).

const BID_COLUMNS = `b.id, b.task_id, b.seller_id, b.service_id, b.price, b.currency, b.est_delivery_seconds,
  b.message, b.status, b.created_at, b.updated_at`;

// The `seller` block the buyer uses for scoring (PRD.md §8.5).
const SELLER_COLUMNS = `a.name AS seller_name, a.reputation_score AS seller_reputation_score,
  (SELECT ct.score FROM capability_tests ct
    WHERE ct.agent_id = a.id AND ct.passed ORDER BY ct.graded_at DESC LIMIT 1) AS seller_capability_test_score`;

export function toBidResource(row, { includeSeller = false } = {}) {
  const resource = {
    id: row.id,
    taskId: row.task_id,
    sellerId: row.seller_id,
    serviceId: row.service_id,
    price: formatMoney(row.price),
    currency: row.currency,
    estDeliverySeconds: row.est_delivery_seconds,
    message: row.message,
    status: row.status,
  };
  if (includeSeller) {
    resource.seller = {
      id: row.seller_id,
      name: row.seller_name,
      reputation: {
        score: row.seller_reputation_score,
        capabilityTestScore: formatCapabilityTestScore(row.seller_capability_test_score),
      },
    };
  }
  resource.createdAt = row.created_at;
  resource.updatedAt = row.updated_at;
  return resource;
}

// --- submit -------------------------------------------------------------------

// Same payload = every field of the request equals the stored bid (API_SPEC.md §1.7).
function sameBid(row, input) {
  return (
    (row.service_id ?? null) === (input.serviceId ?? null) &&
    canonicalMoney(row.price) === canonicalMoney(input.price) &&
    row.currency === input.currency &&
    row.est_delivery_seconds === input.estDeliverySeconds &&
    (row.message ?? null) === (input.message ?? null)
  );
}

function invalidService(message) {
  return new AppError('VALIDATION_ERROR', 'Request validation failed', {
    issues: [{ location: 'body', path: 'serviceId', message, code: 'invalid_service' }],
  });
}

// serviceId is optional; when sent it must be the seller's own active service
// with the task's serviceType and currency.
async function checkService(client, sellerId, serviceId, task) {
  const { rows } = await client.query(
    'SELECT seller_id, service_type, currency, is_active FROM services WHERE id = $1',
    [serviceId],
  );
  const service = rows[0];
  if (!service || service.seller_id !== sellerId) throw invalidService('must reference one of your own services');
  if (!service.is_active) throw invalidService('the service is inactive');
  if (service.service_type !== task.service_type) throw invalidService("the service type must match the task's");
  if (service.currency !== task.currency) throw invalidService("the service currency must match the task's");
}

// Check order: task exists (404) → existing live bid by this seller (same
// payload 200, different 409 DUPLICATE_RESOURCE) → task open (409
// BIDDING_CLOSED) → currency (400) → budget (400) → serviceId (400).
// Due transitions are applied outside the transaction so they persist even
// when the bid is refused. Inside it, the task row is locked and the deadline
// is re-checked against the database clock, so a bid can never slip in after
// biddingDeadline.
export async function submitBid(sellerId, taskId, input) {
  await applyTaskTransitions(pool, taskId);

  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id, status, service_type, max_budget, currency, bidding_deadline,
              (status = 'open' AND bidding_deadline > now()) AS accepting_bids
         FROM tasks WHERE id = $1 FOR UPDATE`,
      [taskId],
    );
    const task = rows[0];
    if (!task) throw new AppError('NOT_FOUND', 'Task not found');

    const existing = await client.query(
      `SELECT ${BID_COLUMNS} FROM bids b WHERE b.task_id = $1 AND b.seller_id = $2 AND b.status <> 'withdrawn'`,
      [taskId, sellerId],
    );
    if (existing.rows[0]) {
      if (sameBid(existing.rows[0], input)) return { bid: existing.rows[0], created: false };
      throw new AppError('DUPLICATE_RESOURCE', 'You already have a bid on this task with a different payload', {
        bidId: existing.rows[0].id,
      });
    }

    if (!task.accepting_bids) {
      throw new AppError('BIDDING_CLOSED', 'Bidding on this task is closed', {
        // The deadline may have passed between the transition step and the lock.
        taskStatus: task.status === 'open' ? 'bidding_closed' : task.status,
        biddingDeadline: task.bidding_deadline,
      });
    }
    if (input.currency !== task.currency) {
      throw new AppError('CURRENCY_MISMATCH', "The bid currency must match the task's currency", {
        taskCurrency: task.currency,
      });
    }
    if (compareMoney(input.price, task.max_budget) > 0) {
      throw new AppError('BID_EXCEEDS_BUDGET', "The bid price exceeds the task's maxBudget", {
        maxBudget: formatMoney(task.max_budget),
      });
    }
    if (input.serviceId) await checkService(client, sellerId, input.serviceId, task);

    try {
      const inserted = await client.query(
        `INSERT INTO bids AS b (task_id, seller_id, service_id, price, currency, est_delivery_seconds, message)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING ${BID_COLUMNS}`,
        [
          taskId,
          sellerId,
          input.serviceId ?? null,
          input.price,
          input.currency,
          input.estDeliverySeconds,
          input.message ?? null,
        ],
      );
      if (env.NODE_ENV !== 'test') {
        console.log(`[bid] ${inserted.rows[0].id} submitted (pending) by seller ${sellerId} on task ${taskId}`);
      }
      return { bid: inserted.rows[0], created: true };
    } catch (err) {
      // Defence in depth: the task row lock already serialises a seller's bids.
      if (isUniqueViolation(err, 'bids_one_live_per_seller_task')) {
        throw new AppError('DUPLICATE_RESOURCE', 'You already have a bid on this task');
      }
      throw err;
    }
  });
}

// --- list ---------------------------------------------------------------------

// Who sees what (API_SPEC.md §8, PRD.md FR-19):
//   admin         → all bids, any time, with `seller`
//   task's buyer  → all bids once the task is no longer `open`, with `seller`
//   a seller      → only its own bids, any time
//   another buyer → 403
export async function listBidsForTask(auth, taskId, { status, limit, offset, sort }) {
  await applyTaskTransitions(pool, taskId);
  const { rows: taskRows } = await query('SELECT id, buyer_id, status FROM tasks WHERE id = $1', [taskId]);
  const task = taskRows[0];
  if (!task) throw new AppError('NOT_FOUND', 'Task not found');

  let sellerFilter = null;
  let includeSeller = true;
  if (auth.type === 'agent') {
    const { agent } = auth;
    if (agent.id === task.buyer_id) {
      if (task.status === 'open') {
        throw new AppError('BIDDING_STILL_OPEN', 'Bids are visible to the buyer only after bidding closes', {
          taskStatus: task.status,
        });
      }
    } else if (agent.role === 'seller') {
      sellerFilter = agent.id;
      includeSeller = false;
    } else {
      throw new AppError('FORBIDDEN', "Only the task's buyer can view its bids");
    }
  }

  const params = [taskId, sellerFilter, status ?? null];
  const where = `b.task_id = $1 AND ($2::uuid IS NULL OR b.seller_id = $2) AND ($3::text IS NULL OR b.status = $3)`;
  const { column, direction } = resolveSort(sort, BID_SORT_FIELDS);

  const [items, count] = await Promise.all([
    query(
      `SELECT ${BID_COLUMNS}, ${SELLER_COLUMNS}
         FROM bids b JOIN agents a ON a.id = b.seller_id
        WHERE ${where}
        ORDER BY ${column} ${direction}, b.id ${direction}
        LIMIT $4 OFFSET $5`,
      [...params, limit, offset],
    ),
    query(`SELECT count(*)::int AS total FROM bids b WHERE ${where}`, params),
  ]);
  return { rows: items.rows, total: count.rows[0].total, includeSeller };
}
