import { TEST_ADMIN_TOKEN } from './helpers/testEnv.js';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { pool, closePool } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { applyOrderTransitions } from '../src/services/orders.service.js';
import { startTestServer } from './helpers/server.js';
import { resetTestDatabase } from './helpers/db.js';
import { createApiClient } from './helpers/api.js';
import { startSellerGate } from './helpers/sellerGate.js';
import {
  awardedOrder,
  deliveredOrder,
  endAwardWindow,
  endBidding,
  marketplace,
  rawOrder,
  rawTaskStatus,
  setOrderTimes,
  sha256,
} from './helpers/marketplace.js';

let server;
let client;
let m;

before(async () => {
  await resetTestDatabase();
  server = await startTestServer(createApp());
  client = createApiClient(server.baseUrl);
  m = marketplace(client);
});

after(async () => {
  await server.close();
  await closePool();
});

const call = (method, path, agent, body) => client.call(method, path, { token: agent?.apiKey ?? agent, body });
const start = (ctx, agent = ctx.sellers[0]) => call('POST', `/orders/${ctx.order.id}/start`, agent);
const deliver = (ctx, body, agent = ctx.sellers[0]) => call('POST', `/orders/${ctx.order.id}/delivery`, agent, body);
const pay = (ctx, agent = ctx.buyer, body = { provider: 'mock' }) => call('POST', `/orders/${ctx.order.id}/payment`, agent, body);
const verify = (ctx, body, agent = ctx.buyer) => call('POST', `/orders/${ctx.order.id}/verification`, agent, body);
const deliveryBody = (ctx, content = '{"ok":true}') => ({
  deliverableUrl: `${ctx.sellers[0].endpointUrl}/deliverables/${ctx.order.id}`,
  deliverableHash: sha256(content),
});
const PASS = {
  passed: true,
  checks: { hashMatches: true, formatValid: true, requiredFieldsPresent: true },
  rating: 5,
  comment: 'Accurate and fast.',
};
const FAIL = { passed: false, checks: { hashMatches: false, formatValid: true, requiredFieldsPresent: true }, rating: 1 };
const count = async (sql, params) => (await pool.query(sql, params)).rows[0].n;

async function paidOrder() {
  const ctx = await awardedOrder(client);
  await deliveredOrder(client, ctx);
  const res = await pay(ctx);
  assert.equal(res.status, 201, res.raw);
  return { ...ctx, transaction: res.body.data.transaction };
}

// ----------------------------------------------------------------------------
describe('POST /orders (accept a bid)', () => {
  test('creates the order: bid accepted, other bids rejected, task awarded, deadlines set', async () => {
    const ctx = await awardedOrder(client, { rationale: 'Lowest price with acceptable ETA.' });
    const { order, bids, task, buyer, sellers } = ctx;
    assert.equal(order.status, 'created');
    assert.equal(order.taskId, task.id);
    assert.equal(order.bidId, bids[0].id);
    assert.equal(order.buyerId, buyer.id);
    assert.equal(order.sellerId, sellers[0].id);
    assert.equal(order.agreedPrice, '7.50');
    assert.equal(order.currency, 'HBAR');
    assert.equal(order.selectionRationale, 'Lowest price with acceptable ETA.');
    for (const field of ['startedAt', 'deliverableUrl', 'deliverableHash', 'deliveredAt', 'paymentDueAt', 'paidAt',
      'verificationDueAt', 'verificationPassed', 'verificationDetails', 'verifiedAt', 'completedAt', 'failureReason',
      'failedAt', 'cancelledAt']) {
      assert.equal(order[field], null, field);
    }
    assert.equal(order.deliveredLate, false);
    assert.equal(order.autoCompleted, false);
    assert.equal(order.transactions, undefined); // ◊ only on GET by id

    // deliveryDueAt = created + bid ETA (90 s, earlier than the task deadline); grace = due + 120 s.
    const due = new Date(order.deliveryDueAt).getTime();
    assert.ok(Math.abs(due - (new Date(order.createdAt).getTime() + 90_000)) < 1000);
    assert.equal(new Date(order.deliveryGraceUntil).getTime(), due + env.ORDER_DELIVERY_GRACE_SECONDS * 1000);

    assert.equal(await rawTaskStatus(task.id), 'awarded');
    const { rows } = await pool.query('SELECT id, status FROM bids WHERE task_id = $1', [task.id]);
    const status = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    assert.equal(status[bids[0].id], 'accepted');
    assert.equal(status[bids[1].id], 'rejected');
  });

  test('deliveryDueAt is capped by the task deliveryDeadline', async () => {
    const ctx = await awardedOrder(client, { bid: { estDeliverySeconds: 10 * 24 * 3600 } });
    assert.equal(ctx.order.deliveryDueAt, ctx.task.deliveryDeadline);
  });

  test('safe retry: same bid and rationale 200; different rationale 409 DUPLICATE_RESOURCE; another bid 409', async () => {
    const ctx = await awardedOrder(client, { rationale: 'why' });
    let res = await call('POST', '/orders', ctx.buyer, { bidId: ctx.bids[0].id, selectionRationale: 'why' });
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.data.id, ctx.order.id);
    res = await call('POST', '/orders', ctx.buyer, { bidId: ctx.bids[0].id, selectionRationale: 'other' });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'DUPLICATE_RESOURCE');
    res = await call('POST', '/orders', ctx.buyer, { bidId: ctx.bids[1].id });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'INVALID_STATE_TRANSITION');
    assert.equal(await count('SELECT count(*)::int AS n FROM orders WHERE task_id = $1', [ctx.task.id]), 1);
  });

  test('bidding still open: 409 BIDDING_STILL_OPEN; after awardDeadline: 409 AWARD_WINDOW_CLOSED', async () => {
    const buyer = await m.buyer();
    const task = await m.createTask(buyer);
    const bid = await m.bid(await m.activeSeller(), task.id);
    let res = await call('POST', '/orders', buyer, { bidId: bid.id });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'BIDDING_STILL_OPEN');

    await endAwardWindow(task.id);
    res = await call('POST', '/orders', buyer, { bidId: bid.id });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'AWARD_WINDOW_CLOSED');
    assert.equal(await rawTaskStatus(task.id), 'expired');
  });

  test('a bid that is not pending cannot be accepted', async () => {
    const buyer = await m.buyer();
    const task = await m.createTask(buyer);
    const bid = await m.bid(await m.activeSeller(), task.id);
    await pool.query("UPDATE bids SET status = 'withdrawn', updated_at = now() WHERE id = $1", [bid.id]);
    await endBidding(task.id);
    const res = await call('POST', '/orders', buyer, { bidId: bid.id });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'INVALID_STATE_TRANSITION');
  });

  test('auth and validation: 401, 403 for sellers, other buyers and admin, 404 unknown bid, 400 bad body', async () => {
    const buyer = await m.buyer();
    const seller = await m.activeSeller();
    const task = await m.createTask(buyer);
    const bid = await m.bid(seller, task.id);
    await endBidding(task.id);
    let res = await call('POST', '/orders', null, { bidId: bid.id });
    assert.equal(res.status, 401);
    res = await call('POST', '/orders', seller, { bidId: bid.id });
    assert.equal(res.status, 403);
    res = await call('POST', '/orders', await m.buyer(), { bidId: bid.id });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN');
    res = await call('POST', '/orders', TEST_ADMIN_TOKEN, { bidId: bid.id });
    assert.equal(res.status, 403);
    res = await call('POST', '/orders', buyer, { bidId: '00000000-0000-4000-8000-000000000000' });
    assert.equal(res.status, 404);
    for (const body of [{}, { bidId: 'x' }, { bidId: bid.id, selectionRationale: 'x'.repeat(2001) }, { bidId: bid.id, extra: 1 }]) {
      res = await call('POST', '/orders', buyer, body);
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    }
    assert.equal(await rawTaskStatus(task.id), 'bidding_closed'); // nothing changed
  });

  test('concurrency: accepting two different bids at once creates exactly one order', async () => {
    const buyer = await m.buyer();
    const task = await m.createTask(buyer);
    const bids = await Promise.all([m.activeSeller(), m.activeSeller(), m.activeSeller()].map(async (s) => m.bid(await s, task.id)));
    await endBidding(task.id);
    const results = await Promise.all(bids.map((b) => call('POST', '/orders', buyer, { bidId: b.id })));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409]);
    assert.equal(await count('SELECT count(*)::int AS n FROM orders WHERE task_id = $1', [task.id]), 1);
    assert.equal(await count("SELECT count(*)::int AS n FROM bids WHERE task_id = $1 AND status = 'accepted'", [task.id]), 1);
  });

  test('concurrency: retrying the same acceptance in parallel returns one 201 and 200s', async () => {
    const buyer = await m.buyer();
    const task = await m.createTask(buyer);
    const bid = await m.bid(await m.activeSeller(), task.id);
    await endBidding(task.id);
    const results = await Promise.all(Array.from({ length: 5 }, () => call('POST', '/orders', buyer, { bidId: bid.id })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 201]);
    assert.equal(new Set(results.map((r) => r.body.data.id)).size, 1);
  });

  test('an awarded task never expires', async () => {
    const ctx = await awardedOrder(client);
    await endAwardWindow(ctx.task.id);
    const res = await client.call('GET', `/tasks/${ctx.task.id}`);
    assert.equal(res.body.data.status, 'awarded');
  });
});

// ----------------------------------------------------------------------------
describe('seller: start and delivery', () => {
  test('start: created -> in_progress; retry 200; only the order seller may start', async () => {
    const ctx = await awardedOrder(client);
    let res = await start(ctx, ctx.buyer);
    assert.equal(res.status, 403);
    res = await start(ctx, ctx.sellers[1]); // the losing seller
    assert.equal(res.status, 403);
    res = await start(ctx);
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.data.status, 'in_progress');
    assert.ok(res.body.data.startedAt);
    const again = await start(ctx);
    assert.equal(again.status, 200);
    assert.equal(again.body.data.startedAt, res.body.data.startedAt);
  });

  test('delivery commits URL and hash, sets paymentDueAt; retry 200; a different hash or URL is 409', async () => {
    const ctx = await awardedOrder(client);
    let res = await deliver(ctx, deliveryBody(ctx));
    assert.equal(res.status, 409, 'must start first');
    assert.equal(res.body.error.code, 'INVALID_STATE_TRANSITION');
    await start(ctx);

    res = await deliver(ctx, deliveryBody(ctx));
    assert.equal(res.status, 200, res.raw);
    const order = res.body.data;
    assert.equal(order.status, 'delivered');
    assert.equal(order.deliverableHash, sha256('{"ok":true}'));
    assert.equal(order.deliveredLate, false);
    assert.equal(
      new Date(order.paymentDueAt).getTime(),
      new Date(order.deliveredAt).getTime() + env.ORDER_PAYMENT_WINDOW_SECONDS * 1000,
    );

    res = await deliver(ctx, deliveryBody(ctx));
    assert.equal(res.status, 200);
    assert.equal(res.body.data.deliveredAt, order.deliveredAt);
    res = await deliver(ctx, deliveryBody(ctx, 'swapped content'));
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'INVALID_STATE_TRANSITION');
    res = await deliver(ctx, { ...deliveryBody(ctx), deliverableUrl: `${ctx.sellers[0].endpointUrl}/other` });
    assert.equal(res.status, 409);
    assert.equal((await rawOrder(ctx.order.id)).deliverable_hash, sha256('{"ok":true}')); // hash never changes

    res = await start(ctx);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'INVALID_STATE_TRANSITION');
  });

  test('delivery validation: URL must be on the seller endpointUrl; hash must be sha256:<64 hex>', async () => {
    const ctx = await awardedOrder(client);
    await start(ctx);
    const url = deliveryBody(ctx).deliverableUrl;
    const cases = [
      [{ deliverableUrl: 'http://evil.example/deliverables/x', deliverableHash: sha256('x') }, 'deliverableUrl'],
      [{ deliverableUrl: url.replace(/:(\d+)\//, (_, p) => `:${Number(p) + 1}/`), deliverableHash: sha256('x') }, 'deliverableUrl'],
      [{ deliverableUrl: url, deliverableHash: 'md5:abc' }, 'deliverableHash'],
      [{ deliverableUrl: url, deliverableHash: sha256('x').toUpperCase().replace('SHA256', 'sha256') }, 'deliverableHash'],
      [{ deliverableUrl: url }, 'deliverableHash'],
      [{ deliverableUrl: url, deliverableHash: sha256('x'), notes: 'removed from the contract' }, ''],
    ];
    for (const [body, path] of cases) {
      const res = await deliver(ctx, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      if (path) assert.equal(res.body.error.details.issues[0].path, path);
    }
    assert.equal((await rawOrder(ctx.order.id)).status, 'in_progress');
  });

  test('delivery after deliveryDueAt but within the grace period is accepted and flagged late', async () => {
    const ctx = await awardedOrder(client);
    await start(ctx);
    await setOrderTimes(ctx.order.id, "delivery_due_at = now() - interval '10 seconds', delivery_grace_until = now() + interval '1 minute'");
    const res = await deliver(ctx, deliveryBody(ctx));
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.data.deliveredLate, true);
  });

  test('after deliveryGraceUntil: start and delivery get 409 DELIVERY_WINDOW_CLOSED and the order fails', async () => {
    for (const started of [false, true]) {
      const ctx = await awardedOrder(client);
      if (started) await start(ctx);
      await setOrderTimes(ctx.order.id, "delivery_due_at = now() - interval '5 minutes', delivery_grace_until = now() - interval '1 second'");
      const res = started ? await deliver(ctx, deliveryBody(ctx)) : await start(ctx);
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, 'DELIVERY_WINDOW_CLOSED');
      const raw = await rawOrder(ctx.order.id);
      assert.equal(raw.status, 'failed');
      assert.equal(raw.failure_reason, 'DELIVERY_TIMEOUT');
      assert.ok(raw.failed_at);
    }
  });
});

// ----------------------------------------------------------------------------
describe('mock payment (POST /orders/:id/payment)', () => {
  test('payment before delivery is 409; seller, other buyer and admin are 403', async () => {
    const ctx = await awardedOrder(client);
    let res = await pay(ctx);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'INVALID_STATE_TRANSITION');
    await start(ctx);
    res = await pay(ctx);
    assert.equal(res.status, 409);
    await deliver(ctx, deliveryBody(ctx));
    res = await pay(ctx, ctx.sellers[0]);
    assert.equal(res.status, 403);
    res = await pay(ctx, await m.buyer());
    assert.equal(res.status, 403);
    res = await pay(ctx, TEST_ADMIN_TOKEN);
    assert.equal(res.status, 403);
    assert.equal(await count('SELECT count(*)::int AS n FROM transactions WHERE order_id = $1', [ctx.order.id]), 0);
  });

  test('x402 is not enabled: 503 PAYMENT_PROVIDER_UNAVAILABLE; bad bodies are 400', async () => {
    const ctx = await awardedOrder(client);
    await deliveredOrder(client, ctx);
    let res = await pay(ctx, ctx.buyer, { provider: 'x402', hederaTransactionId: '0.0.1@1733400000.1' });
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, 'PAYMENT_PROVIDER_UNAVAILABLE');
    for (const body of [{}, { provider: 'paypal' }, { provider: 'mock', amount: '1' }]) {
      res = await pay(ctx, ctx.buyer, body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal((await rawOrder(ctx.order.id)).status, 'delivered');
  });

  test('settles with a confirmed mock transaction; the order becomes paid', async () => {
    const ctx = await awardedOrder(client);
    await deliveredOrder(client, ctx);
    const res = await pay(ctx);
    assert.equal(res.status, 201, res.raw);
    const { order, transaction } = res.body.data;
    assert.equal(order.status, 'paid');
    assert.ok(order.paidAt);
    assert.equal(
      new Date(order.verificationDueAt).getTime(),
      new Date(order.paidAt).getTime() + env.ORDER_VERIFICATION_WINDOW_SECONDS * 1000,
    );
    assert.equal(transaction.orderId, ctx.order.id);
    assert.equal(transaction.payerId, ctx.buyer.id);
    assert.equal(transaction.payeeId, ctx.sellers[0].id);
    assert.equal(transaction.reportedBy, ctx.buyer.id);
    assert.equal(transaction.amount, '7.50');
    assert.equal(transaction.currency, 'HBAR');
    assert.equal(transaction.provider, 'mock');
    assert.equal(transaction.network, 'mock'); // simulated, never a blockchain network
    assert.equal(transaction.hederaTransactionId, null);
    assert.match(transaction.paymentReference, /^mock_[0-9a-f-]{36}$/);
    assert.equal(transaction.status, 'confirmed');
    assert.ok(transaction.confirmedAt);
  });

  test('idempotent: retries return the same transaction with 200 and never charge twice', async () => {
    const ctx = await paidOrder();
    const res = await pay(ctx);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.transaction.id, ctx.transaction.id);
    await verify(ctx, PASS);
    const later = await pay(ctx);
    assert.equal(later.status, 200, 'still a safe retry after completion');
    assert.equal(later.body.data.transaction.id, ctx.transaction.id);
    assert.equal(await count('SELECT count(*)::int AS n FROM transactions WHERE order_id = $1', [ctx.order.id]), 1);
  });

  test('concurrency: parallel payment requests create one transaction', async () => {
    const ctx = await awardedOrder(client);
    await deliveredOrder(client, ctx);
    const results = await Promise.all(Array.from({ length: 6 }, () => pay(ctx)));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 201]);
    assert.equal(new Set(results.map((r) => r.body.data.transaction.id)).size, 1);
    assert.equal(await count('SELECT count(*)::int AS n FROM transactions WHERE order_id = $1', [ctx.order.id]), 1);
  });

  test('after paymentDueAt: the order is cancelled (PAYMENT_TIMEOUT) and payment is refused', async () => {
    const ctx = await awardedOrder(client);
    await deliveredOrder(client, ctx);
    await setOrderTimes(ctx.order.id, "payment_due_at = now() - interval '1 second'");
    const res = await pay(ctx);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'INVALID_STATE_TRANSITION');
    assert.equal(res.body.error.details.status, 'cancelled');
    const raw = await rawOrder(ctx.order.id);
    assert.equal(raw.failure_reason, 'PAYMENT_TIMEOUT');
    assert.ok(raw.cancelled_at);
  });
});

// ----------------------------------------------------------------------------
describe('buyer verification and review', () => {
  test('passed: order completed, review created, seller reputation recalculated; retry 200; conflict 409', async () => {
    const ctx = await paidOrder();
    const res = await verify(ctx, PASS);
    assert.equal(res.status, 200, res.raw);
    const { order, review } = res.body.data;
    assert.equal(order.status, 'completed');
    assert.equal(order.verificationPassed, true);
    assert.deepEqual(order.verificationDetails, PASS.checks);
    assert.ok(order.verifiedAt && order.completedAt);
    assert.equal(order.autoCompleted, false);
    assert.deepEqual(
      { orderId: review.orderId, reviewerId: review.reviewerId, revieweeId: review.revieweeId, rating: review.rating, comment: review.comment },
      { orderId: ctx.order.id, reviewerId: ctx.buyer.id, revieweeId: ctx.sellers[0].id, rating: 5, comment: 'Accurate and fast.' },
    );

    const again = await verify(ctx, PASS);
    assert.equal(again.status, 200);
    assert.equal(again.body.data.review.id, review.id);
    const conflict = await verify(ctx, { ...PASS, rating: 4 });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'INVALID_STATE_TRANSITION');

    const profile = await client.call('GET', `/agents/${ctx.sellers[0].id}`);
    assert.equal(profile.body.data.reputation.score, '100.00');
  });

  test('failed verification: verification_failed, the payment stays (no refund)', async () => {
    const ctx = await paidOrder();
    const res = await verify(ctx, FAIL);
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.data.order.status, 'verification_failed');
    assert.equal(res.body.data.order.verificationPassed, false);
    assert.ok(res.body.data.order.completedAt);
    const tx = (await pool.query('SELECT status FROM transactions WHERE order_id = $1', [ctx.order.id])).rows;
    assert.deepEqual(tx, [{ status: 'confirmed' }]);
  });

  test('rules: only paid orders, only the buyer; passed must match the checks; rating 1–5 required', async () => {
    const ctx = await awardedOrder(client);
    await deliveredOrder(client, ctx);
    let res = await verify(ctx, PASS);
    assert.equal(res.status, 409, 'not paid yet');
    await pay(ctx);
    res = await verify(ctx, PASS, ctx.sellers[0]);
    assert.equal(res.status, 403);
    for (const body of [
      { ...PASS, passed: false },
      { ...FAIL, passed: true },
      { ...PASS, rating: 0 },
      { ...PASS, rating: 6 },
      { ...PASS, rating: 4.5 },
      { passed: true, checks: PASS.checks },
      { ...PASS, checks: { hashMatches: true, formatValid: true } },
      { ...PASS, comment: 'x'.repeat(2001) },
      { ...PASS, extra: true },
    ]) {
      res = await verify(ctx, body);
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 100));
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    }
    assert.equal((await rawOrder(ctx.order.id)).status, 'paid');
  });

  test('after verificationDueAt the order auto-completes and verification is refused', async () => {
    const ctx = await paidOrder();
    await setOrderTimes(ctx.order.id, "verification_due_at = now() - interval '1 second'");
    const res = await verify(ctx, PASS);
    assert.equal(res.status, 409);
    const raw = await rawOrder(ctx.order.id);
    assert.equal(raw.status, 'completed');
    assert.equal(raw.auto_completed, true);
    assert.equal(raw.verification_passed, null);
    assert.equal(await count('SELECT count(*)::int AS n FROM reviews WHERE order_id = $1', [ctx.order.id]), 0);
  });
});

// ----------------------------------------------------------------------------
describe('GET /orders and GET /orders/:orderId', () => {
  test('buyer, seller and admin can read; others 403; anonymous 401; ◊ fields only by id', async () => {
    const ctx = await paidOrder();
    for (const reader of [ctx.buyer, ctx.sellers[0], TEST_ADMIN_TOKEN]) {
      const res = await call('GET', `/orders/${ctx.order.id}`, reader);
      assert.equal(res.status, 200, res.raw);
      assert.equal(res.body.data.transactions.length, 1);
      assert.equal(res.body.data.transactions[0].id, ctx.transaction.id);
      assert.equal(res.body.data.review, null);
    }
    let res = await call('GET', `/orders/${ctx.order.id}`, ctx.sellers[1]);
    assert.equal(res.status, 403);
    res = await call('GET', `/orders/${ctx.order.id}`, null);
    assert.equal(res.status, 401);
    res = await call('GET', '/orders/00000000-0000-4000-8000-000000000000', ctx.buyer);
    assert.equal(res.status, 404);

    await verify(ctx, PASS);
    res = await call('GET', `/orders/${ctx.order.id}`, ctx.buyer);
    assert.equal(res.body.data.review.rating, 5);
    const list = await call('GET', '/orders', ctx.buyer);
    assert.equal(list.body.data[0].transactions, undefined);
  });

  test('agents list only their own orders; filters narrow further; admin sees all', async () => {
    const a = await awardedOrder(client);
    const b = await awardedOrder(client);
    let res = await call('GET', '/orders', a.buyer);
    assert.deepEqual(res.body.data.map((o) => o.id), [a.order.id]);
    res = await call('GET', `/orders?sellerId=${b.sellers[0].id}`, a.buyer);
    assert.deepEqual(res.body.data, [], "cannot list another agent's orders through a filter");
    res = await call('GET', `/orders?sellerId=${a.sellers[0].id}&status=created`, a.sellers[0]);
    assert.deepEqual(res.body.data.map((o) => o.id), [a.order.id]);
    res = await call('GET', '/orders?status=paid', a.sellers[0]);
    assert.deepEqual(res.body.data, []);
    res = await call('GET', '/orders?limit=100', TEST_ADMIN_TOKEN);
    assert.ok(res.body.data.some((o) => o.id === a.order.id) && res.body.data.some((o) => o.id === b.order.id));
    for (const qs of ['status=rejected', 'sort=price', 'buyerId=x']) {
      res = await call('GET', `/orders?${qs}`, a.buyer);
      assert.equal(res.status, 400, qs);
    }
    res = await call('GET', '/orders', null);
    assert.equal(res.status, 401);
  });
});

// ----------------------------------------------------------------------------
describe('time-based order transitions (sweep)', () => {
  test('one sweep applies DELIVERY_TIMEOUT, PAYMENT_TIMEOUT and auto-complete, and is idempotent', async () => {
    const late = await awardedOrder(client);
    await setOrderTimes(late.order.id, "delivery_due_at = now() - interval '5 minutes', delivery_grace_until = now() - interval '1 second'");
    const unpaid = await awardedOrder(client);
    await deliveredOrder(client, unpaid);
    await setOrderTimes(unpaid.order.id, "payment_due_at = now() - interval '1 second'");
    const unverified = await paidOrder();
    await setOrderTimes(unverified.order.id, "verification_due_at = now() - interval '1 second'");

    const first = await applyOrderTransitions();
    assert.ok(first.failed.includes(late.order.id));
    assert.ok(first.cancelled.includes(unpaid.order.id));
    assert.ok(first.completed.includes(unverified.order.id));
    assert.equal((await rawOrder(late.order.id)).status, 'failed');
    assert.equal((await rawOrder(unpaid.order.id)).status, 'cancelled');
    const done = await rawOrder(unverified.order.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.auto_completed, true);

    const second = await applyOrderTransitions();
    for (const id of [late.order.id, unpaid.order.id, unverified.order.id]) {
      assert.ok(![...second.failed, ...second.cancelled, ...second.completed].includes(id));
    }
  });

  test('PAYMENT_TIMEOUT never fires while a settlement is pending', async () => {
    const ctx = await awardedOrder(client);
    await deliveredOrder(client, ctx);
    await pool.query(
      `INSERT INTO transactions (order_id, payer_id, payee_id, amount, currency, provider, network, payment_reference, status)
       VALUES ($1, $2, $3, 7.5, 'HBAR', 'x402', 'hedera-testnet', 'pending-ref-1', 'pending')`,
      [ctx.order.id, ctx.buyer.id, ctx.sellers[0].id],
    );
    await setOrderTimes(ctx.order.id, "payment_due_at = now() - interval '1 second'");
    await applyOrderTransitions();
    assert.equal((await rawOrder(ctx.order.id)).status, 'delivered');
  });

  test('concurrent sweeps and reads apply each transition once', async () => {
    const ctx = await awardedOrder(client);
    await setOrderTimes(ctx.order.id, "delivery_due_at = now() - interval '5 minutes', delivery_grace_until = now() - interval '1 second'");
    const results = await Promise.all([
      applyOrderTransitions(),
      applyOrderTransitions(),
      call('GET', `/orders/${ctx.order.id}`, ctx.buyer),
      applyOrderTransitions(ctx.order.id),
    ]);
    const sweeps = results.filter((r) => r.failed);
    assert.ok(sweeps.filter((r) => r.failed.includes(ctx.order.id)).length <= 1);
    assert.equal(results[2].body.data.status, 'failed');
  });
});

// ----------------------------------------------------------------------------
describe('reputation (DATABASE_SCHEMA.md §5)', () => {
  const profile = async (seller) => (await client.call('GET', `/agents/${seller.id}`)).body.data.reputation;

  test('no finished orders: score null, counts 0, rates null', async () => {
    const seller = await m.activeSeller();
    const rep = await profile(seller);
    assert.deepEqual(
      { ...rep, capabilityTestScore: undefined },
      {
        score: null, completionRate: null, averageRating: null, onTimeRate: null,
        completedOrders: 0, verificationFailedOrders: 0, failedOrders: 0, ratingsCount: 0, capabilityTestScore: undefined,
      },
    );
  });

  test('with ratings: 1 completed (rating 5, on time) + 1 DELIVERY_TIMEOUT = 80.00', async () => {
    const seller = await m.activeSeller();
    const other = await m.activeSeller();
    const good = await awardedOrder(client, { sellers: [seller, other] });
    await deliveredOrder(client, good);
    await pay(good);
    await verify(good, PASS);
    const bad = await awardedOrder(client, { sellers: [seller, other] });
    await setOrderTimes(bad.order.id, "delivery_due_at = now() - interval '5 minutes', delivery_grace_until = now() - interval '1 second'");
    await applyOrderTransitions();

    // completion 1/2, rating 5/5, on time 1/1 → 100 × (0.40·0.5 + 0.35·1 + 0.25·1) = 80.00
    assert.deepEqual(await profile(seller), {
      score: '80.00', completionRate: '0.50', averageRating: '5.00', onTimeRate: '1.00',
      completedOrders: 1, verificationFailedOrders: 0, failedOrders: 1, ratingsCount: 1, capabilityTestScore: null,
    });
  });

  test('without ratings: an auto-completed late order = 61.54; PAYMENT_TIMEOUT does not count', async () => {
    const seller = await m.activeSeller();
    const other = await m.activeSeller();
    const ctx = await awardedOrder(client, { sellers: [seller, other] });
    await start(ctx);
    await setOrderTimes(ctx.order.id, "delivery_due_at = now() - interval '10 seconds'");
    await deliver(ctx, deliveryBody(ctx));
    await pay(ctx);
    await setOrderTimes(ctx.order.id, "verification_due_at = now() - interval '1 second'");
    await applyOrderTransitions();

    const unpaid = await awardedOrder(client, { sellers: [seller, other] });
    await deliveredOrder(client, unpaid);
    await setOrderTimes(unpaid.order.id, "payment_due_at = now() - interval '1 second'");
    await applyOrderTransitions();
    assert.equal((await rawOrder(unpaid.order.id)).status, 'cancelled');

    // completion 1/1, on time 0/1, no ratings → 100 × (0.40/0.65) = 61.54
    const rep = await profile(seller);
    assert.equal(rep.score, '61.54');
    assert.equal(rep.onTimeRate, '0.00');
    assert.equal(rep.averageRating, null);
    assert.equal(rep.completedOrders, 1);
  });

  test('verification_failed lowers the completion rate', async () => {
    const seller = await m.activeSeller();
    const ctx = await awardedOrder(client, { sellers: [seller, await m.activeSeller()] });
    await deliveredOrder(client, ctx);
    await pay(ctx);
    await verify(ctx, FAIL);
    // completion 0/1, rating 1/5, on time 1/1 → 100 × (0 + 0.35·0.2 + 0.25) = 32.00
    const rep = await profile(seller);
    assert.equal(rep.score, '32.00');
    assert.equal(rep.verificationFailedOrders, 1);
  });
});

// ----------------------------------------------------------------------------
describe('end to end: pay on retrieval through a seller payment gate (test stand-in)', () => {
  let gate;
  before(async () => {
    gate = await startSellerGate(server.baseUrl);
  });
  after(async () => {
    await gate.close();
  });

  test('402 → mock payment → 200 with the reference, hash verified, never charged twice', async () => {
    const seller = await client.registerAgent('seller', { endpointUrl: gate.url });
    await pool.query("UPDATE agents SET status = 'active', updated_at = now() WHERE id = $1", [seller.id]);
    gate.setSellerKey(seller.apiKey);
    const ctx = await awardedOrder(client, { sellers: [seller, await m.activeSeller()] });

    const content = JSON.stringify({ region: 'north', mean: '12.40', median: '11.00', summary: 'Stable.' });
    gate.publish(ctx.order.id, content);
    const url = `${gate.url}/deliverables/${ctx.order.id}`;

    // Before delivery the gate refuses to serve anything.
    let res = await fetch(url);
    assert.equal(res.status, 409);
    await start(ctx, seller);
    const delivered = await deliver(ctx, { deliverableUrl: url, deliverableHash: sha256(content) }, seller);
    assert.equal(delivered.status, 200, delivered.raw);

    // 1. First retrieval: 402 with the payment requirement.
    res = await fetch(delivered.body.data.deliverableUrl);
    assert.equal(res.status, 402);
    const requirement = await res.json();
    // 2. The buyer checks amount, currency, order ID and recipient before paying.
    assert.deepEqual(requirement, {
      provider: 'mock', orderId: ctx.order.id, amount: ctx.order.agreedPrice, currency: 'HBAR', payTo: seller.id,
    });
    // 3. Mock settlement through the backend.
    const payment = await pay(ctx);
    assert.equal(payment.status, 201);
    const reference = payment.body.data.transaction.paymentReference;

    // 4. Retry with the reference: 200 and the committed content.
    res = await fetch(url, { headers: { 'x-payment-reference': reference } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-payment-reference'), reference);
    const body = await res.text();
    assert.equal(sha256(body), delivered.body.data.deliverableHash, 'hash matches the commitment');

    // 5. Retrieval without or with a wrong reference after payment: 403, never another 402.
    for (const headers of [{}, { 'x-payment-reference': 'mock_00000000-0000-4000-8000-000000000000' }]) {
      res = await fetch(url, { headers });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error.code, 'PAYMENT_REFERENCE_REQUIRED');
    }
    // 6. A repeated retrieval and a repeated payment never create a second transaction.
    res = await fetch(url, { headers: { 'x-payment-reference': reference } });
    assert.equal(res.status, 200);
    assert.equal((await pay(ctx)).status, 200);
    assert.equal(await count('SELECT count(*)::int AS n FROM transactions WHERE order_id = $1', [ctx.order.id]), 1);

    // 7. Verification with the hash check result.
    const result = await verify(ctx, PASS);
    assert.equal(result.status, 200);
    assert.equal(result.body.data.order.status, 'completed');
    res = await fetch(url, { headers: { 'x-payment-reference': reference } });
    assert.equal(res.status, 200, 'still retrievable after completion with the reference');
  });
});
