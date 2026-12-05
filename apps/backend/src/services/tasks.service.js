import { env } from '../config/env.js';
import { pool, query } from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { isUniqueViolation } from '../utils/dbErrors.js';
import { canonicalMoney, formatMoney } from '../utils/money.js';
import { resolveSort } from '../schemas/common.js';
import { TASK_SORT_FIELDS } from '../schemas/tasks.schemas.js';

// Buyer tasks (PRD.md FR-15–FR-21, §10.2; API_SPEC.md §7).

const TASK_COLUMNS = `t.id, t.buyer_id, t.client_reference, t.service_type, t.title, t.description, t.input_spec,
  t.max_budget, t.currency, t.bidding_deadline, t.award_deadline, t.delivery_deadline, t.status,
  t.created_at, t.updated_at,
  (SELECT count(*)::int FROM bids b WHERE b.task_id = t.id AND b.status <> 'withdrawn') AS bid_count`;

// --- time-based transitions (ARCHITECTURE.md §9) ------------------------------
// Guarded by `WHERE status = <expected>`, so running them on access and in the
// sweep at the same time is safe. `taskId = null` applies them to every task.

const CLOSE_BIDDING_SQL = `
  UPDATE tasks SET status = 'bidding_closed', updated_at = now()
   WHERE status = 'open' AND bidding_deadline <= now() AND ($1::uuid IS NULL OR id = $1)
  RETURNING id`;

// A task with an order is never `bidding_closed` (it is `awarded`), so the
// NOT EXISTS guard only matters once orders exist (Step 7).
const EXPIRE_SQL = `
  WITH expired AS (
    UPDATE tasks t SET status = 'expired', updated_at = now()
     WHERE t.status = 'bidding_closed' AND t.award_deadline <= now() AND ($1::uuid IS NULL OR t.id = $1)
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.task_id = t.id)
    RETURNING t.id
  ), rejected AS (
    UPDATE bids b SET status = 'rejected', updated_at = now()
      FROM expired e
     WHERE b.task_id = e.id AND b.status = 'pending'
    RETURNING b.id
  )
  SELECT COALESCE((SELECT array_agg(id) FROM expired), '{}') AS expired_ids,
         (SELECT count(*)::int FROM rejected) AS rejected_bids`;

function logTransitions({ closed, expired, rejectedBids }) {
  if (env.NODE_ENV === 'test') return;
  for (const id of closed) console.log(`[task] ${id} open -> bidding_closed (biddingDeadline passed)`);
  for (const id of expired) console.log(`[task] ${id} bidding_closed -> expired (awardDeadline passed, no award)`);
  if (rejectedBids > 0) console.log(`[bid] ${rejectedBids} pending bid(s) -> rejected (task expired)`);
}

export async function applyTaskTransitions(executor = pool, taskId = null) {
  const closedResult = await executor.query(CLOSE_BIDDING_SQL, [taskId]);
  const expiredResult = await executor.query(EXPIRE_SQL, [taskId]);
  const result = {
    closed: closedResult.rows.map((row) => row.id),
    expired: expiredResult.rows[0].expired_ids,
    rejectedBids: expiredResult.rows[0].rejected_bids,
  };
  logTransitions(result);
  return result;
}

// --- resource mapping ---------------------------------------------------------

export function toTaskResource(row) {
  return {
    id: row.id,
    buyerId: row.buyer_id,
    clientReference: row.client_reference,
    serviceType: row.service_type,
    title: row.title,
    description: row.description,
    inputSpec: row.input_spec,
    maxBudget: formatMoney(row.max_budget),
    currency: row.currency,
    biddingDeadline: row.bidding_deadline,
    awardDeadline: row.award_deadline,
    deliveryDeadline: row.delivery_deadline,
    status: row.status,
    bidCount: row.bid_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// --- create -------------------------------------------------------------------

// JSON with sorted object keys, so two equal objects compare equal.
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function resolveDeadlines(input) {
  const biddingDeadline = new Date(input.biddingDeadline);
  const awardDeadline = input.awardDeadline
    ? new Date(input.awardDeadline)
    : new Date(biddingDeadline.getTime() + env.TASK_AWARD_WINDOW_SECONDS * 1000);
  return { biddingDeadline, awardDeadline, deliveryDeadline: new Date(input.deliveryDeadline) };
}

// Same payload = every field of the request equals the stored task
// (API_SPEC.md §1.7). Deadlines are compared to the millisecond.
function sameTask(row, input, deadlines) {
  return (
    row.service_type === input.serviceType &&
    row.title === input.title &&
    (row.description ?? null) === (input.description ?? null) &&
    stableJson(row.input_spec) === stableJson(input.inputSpec ?? {}) &&
    canonicalMoney(row.max_budget) === canonicalMoney(input.maxBudget) &&
    row.currency === input.currency &&
    row.bidding_deadline.getTime() === deadlines.biddingDeadline.getTime() &&
    row.award_deadline.getTime() === deadlines.awardDeadline.getTime() &&
    row.delivery_deadline.getTime() === deadlines.deliveryDeadline.getTime()
  );
}

async function findByClientReference(buyerId, clientReference) {
  const { rows } = await query(`SELECT ${TASK_COLUMNS} FROM tasks t WHERE t.buyer_id = $1 AND t.client_reference = $2`, [
    buyerId,
    clientReference,
  ]);
  return rows[0] ?? null;
}

// A repeat with the same clientReference: 200 with the current task if the
// payload matches, otherwise 409. Checked before the deadline rule, so a
// retry still succeeds after biddingDeadline has passed.
async function resolveRetry(existing, input, deadlines) {
  if (!sameTask(existing, input, deadlines)) {
    throw new AppError('DUPLICATE_RESOURCE', 'A task with this clientReference already exists with a different payload', {
      field: 'clientReference',
    });
  }
  return { task: await getTaskById(existing.id), created: false };
}

export async function createTask(buyerId, input) {
  const deadlines = resolveDeadlines(input);

  if (input.clientReference !== undefined) {
    const existing = await findByClientReference(buyerId, input.clientReference);
    if (existing) return resolveRetry(existing, input, deadlines);
  }

  const { biddingDeadline, awardDeadline, deliveryDeadline } = deadlines;
  if (!(Date.now() < biddingDeadline && biddingDeadline < awardDeadline && awardDeadline < deliveryDeadline)) {
    throw new AppError(
      'DEADLINE_INVALID',
      'Deadlines must satisfy now < biddingDeadline < awardDeadline < deliveryDeadline' +
        (input.awardDeadline ? '' : ` (awardDeadline defaults to biddingDeadline + ${env.TASK_AWARD_WINDOW_SECONDS} s)`),
    );
  }

  try {
    const { rows } = await query(
      `INSERT INTO tasks AS t (buyer_id, client_reference, service_type, title, description, input_spec,
                               max_budget, currency, bidding_deadline, award_deadline, delivery_deadline)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING ${TASK_COLUMNS}`,
      [
        buyerId,
        input.clientReference ?? null,
        input.serviceType,
        input.title,
        input.description ?? null,
        input.inputSpec ?? {},
        input.maxBudget,
        input.currency,
        biddingDeadline,
        awardDeadline,
        deliveryDeadline,
      ],
    );
    if (env.NODE_ENV !== 'test') console.log(`[task] ${rows[0].id} created (open) by buyer ${buyerId}`);
    return { task: rows[0], created: true };
  } catch (err) {
    // Concurrent request with the same clientReference: resolve like a retry.
    if (isUniqueViolation(err, 'tasks_buyer_client_reference_key')) {
      const existing = await findByClientReference(buyerId, input.clientReference);
      if (existing) return resolveRetry(existing, input, deadlines);
    }
    throw err;
  }
}

// --- read ---------------------------------------------------------------------

export async function getTaskById(taskId) {
  await applyTaskTransitions(pool, taskId);
  const { rows } = await query(`SELECT ${TASK_COLUMNS} FROM tasks t WHERE t.id = $1`, [taskId]);
  return rows[0] ?? null;
}

export async function listTasks({ status, serviceType, buyerId, limit, offset, sort }) {
  await applyTaskTransitions(pool);

  const params = [status ?? null, serviceType ?? null, buyerId ?? null];
  const where = `($1::text IS NULL OR t.status = $1)
    AND ($2::text IS NULL OR t.service_type = $2)
    AND ($3::uuid IS NULL OR t.buyer_id = $3)`;
  const { column, direction } = resolveSort(sort, TASK_SORT_FIELDS);

  const [items, count] = await Promise.all([
    query(
      `SELECT ${TASK_COLUMNS} FROM tasks t WHERE ${where}
        ORDER BY ${column} ${direction}, t.id ${direction}
        LIMIT $4 OFFSET $5`,
      [...params, limit, offset],
    ),
    query(`SELECT count(*)::int AS total FROM tasks t WHERE ${where}`, params),
  ]);
  return { rows: items.rows, total: count.rows[0].total };
}
