import { TEST_ADMIN_TOKEN } from './helpers/testEnv.js';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { pool, closePool } from '../src/config/db.js';
import { startTestServer } from './helpers/server.js';
import { resetTestDatabase } from './helpers/db.js';
import { createApiClient } from './helpers/api.js';
import { awardedOrder, deliveredOrder, marketplace } from './helpers/marketplace.js';

let server;
let client;
let m;

// Fixture: buyer1 paid two orders to seller1; buyer2 paid one order to seller2.
// The x402 rows belong to two further buyers (failed → seller1, pending → seller2).
// Plus two x402 rows inserted directly (x402 isn't enabled): one failed, one
// pending, so status/provider filters and null confirmedAt sorting are covered.
const fx = {};

const get = (path, auth) => client.call('GET', path, { token: auth?.apiKey ?? auth });

async function paid(sellers) {
  const ctx = await awardedOrder(client, { sellers });
  await deliveredOrder(client, ctx);
  const res = await client.call('POST', `/orders/${ctx.order.id}/payment`, { token: ctx.buyer.apiKey, body: { provider: 'mock' } });
  assert.equal(res.status, 201, res.raw);
  return { ...ctx, transaction: res.body.data.transaction };
}

async function insertX402(ctx, status, reference) {
  const { rows } = await pool.query(
    `INSERT INTO transactions (order_id, payer_id, payee_id, reported_by, amount, currency, provider, network,
                               payment_reference, hedera_transaction_id, x402_payload, status, failure_reason)
     VALUES ($1, $2, $3, $2, 7.5, 'HBAR', 'x402', 'hedera-testnet', $4, $4, '{"secret":"payload"}', $5, $6)
     RETURNING id`,
    [ctx.order.id, ctx.buyer.id, ctx.sellers[0].id, reference, status, status === 'failed' ? 'Mirror Node mismatch' : null],
  );
  return rows[0].id;
}

before(async () => {
  await resetTestDatabase();
  server = await startTestServer(createApp());
  client = createApiClient(server.baseUrl);
  m = marketplace(client);

  fx.seller1 = await m.activeSeller();
  fx.seller2 = await m.activeSeller();
  fx.loser = await m.activeSeller();
  fx.a = await paid([fx.seller1, fx.loser]);
  fx.buyer1 = fx.a.buyer;
  // A second order for buyer1 → seller1 needs the same buyer: build it by hand.
  const task = await m.createTask(fx.buyer1);
  const bid = await m.bid(fx.seller1, task.id, { price: '9.25' });
  await pool.query("UPDATE tasks SET bidding_deadline = now() - interval '1 second', updated_at = now() WHERE id = $1", [task.id]);
  const order = (await client.call('POST', '/orders', { token: fx.buyer1.apiKey, body: { bidId: bid.id } })).body.data;
  fx.b = { buyer: fx.buyer1, sellers: [fx.seller1], order };
  await deliveredOrder(client, fx.b);
  fx.b.transaction = (await client.call('POST', `/orders/${order.id}/payment`, { token: fx.buyer1.apiKey, body: { provider: 'mock' } })).body.data.transaction;

  fx.c = await paid([fx.seller2, fx.loser]);
  fx.buyer2 = fx.c.buyer;

  fx.failedCtx = await awardedOrder(client, { sellers: [fx.seller1, fx.loser] });
  await deliveredOrder(client, fx.failedCtx);
  fx.failedId = await insertX402(fx.failedCtx, 'failed', '0.0.1-1733400000-000000001');
  fx.pendingCtx = await awardedOrder(client, { sellers: [fx.seller2, fx.loser] });
  await deliveredOrder(client, fx.pendingCtx);
  fx.pendingId = await insertX402(fx.pendingCtx, 'pending', '0.0.1-1733400000-000000002');
});

after(async () => {
  await server.close();
  await closePool();
});

describe('GET /transactions/:transactionId', () => {
  test('payer and payee get the full Transaction resource, matching the payment response', async () => {
    for (const reader of [fx.buyer1, fx.seller1, TEST_ADMIN_TOKEN]) {
      const res = await get(`/transactions/${fx.a.transaction.id}`, reader);
      assert.equal(res.status, 200, res.raw);
      assert.deepEqual(res.body.data, fx.a.transaction);
    }
    const tx = fx.a.transaction;
    assert.deepEqual(Object.keys(tx), [
      'id', 'orderId', 'payerId', 'payeeId', 'amount', 'currency', 'provider', 'network', 'paymentReference',
      'hederaTransactionId', 'status', 'failureReason', 'reportedBy', 'confirmationAttempts', 'lastCheckedAt',
      'confirmedAt', 'createdAt', 'updatedAt',
    ]);
    assert.equal(tx.payerId, fx.buyer1.id);
    assert.equal(tx.payeeId, fx.seller1.id);
    assert.equal(tx.amount, '7.50');
    assert.equal(tx.provider, 'mock');
    assert.equal(tx.network, 'mock');
    assert.equal(tx.status, 'confirmed');
  });

  test('other agents 403; anonymous and invalid credentials 401; unknown 404; malformed 400', async () => {
    for (const outsider of [fx.buyer2, fx.seller2, fx.loser]) {
      const res = await get(`/transactions/${fx.a.transaction.id}`, outsider);
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, 'FORBIDDEN');
    }
    assert.equal((await get(`/transactions/${fx.a.transaction.id}`)).status, 401);
    assert.equal((await get(`/transactions/${fx.a.transaction.id}`, 'asm_invalid')).status, 401);
    const unknown = await get('/transactions/00000000-0000-4000-8000-000000000000', fx.buyer1);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, 'NOT_FOUND');
    const malformed = await get('/transactions/not-a-uuid', fx.buyer1);
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.error.code, 'VALIDATION_ERROR');
  });

  test('a pending transaction is returned unchanged (x402 is not enabled, nothing to re-check)', async () => {
    const res = await get(`/transactions/${fx.pendingId}`, fx.pendingCtx.buyer);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'pending');
    assert.equal(res.body.data.confirmedAt, null);
    assert.equal(res.body.data.provider, 'x402');
    assert.equal(JSON.stringify(res.body).includes('secret'), false, 'x402_payload is never returned');
  });
});

describe('GET /transactions', () => {
  const ids = (res) => res.body.data.map((tx) => tx.id);

  test('agents see only transactions where they are payer or payee; admin sees all', async () => {
    let res = await get('/transactions', fx.buyer1);
    assert.equal(res.status, 200);
    assert.deepEqual(new Set(ids(res)), new Set([fx.a.transaction.id, fx.b.transaction.id]));
    res = await get('/transactions', fx.failedCtx.buyer);
    assert.deepEqual(ids(res), [fx.failedId]);
    res = await get('/transactions', fx.seller1);
    assert.deepEqual(new Set(ids(res)), new Set([fx.a.transaction.id, fx.b.transaction.id, fx.failedId]));
    res = await get('/transactions', fx.seller2);
    assert.deepEqual(new Set(ids(res)), new Set([fx.c.transaction.id, fx.pendingId]));
    res = await get('/transactions', fx.loser);
    assert.deepEqual(res.body.data, []);
    assert.equal(res.body.pagination.total, 0);
    res = await get('/transactions', TEST_ADMIN_TOKEN);
    assert.equal(res.body.pagination.total, 5);
  });

  test("filters: agentId (an agent can't see another agent's history), orderId, status, provider", async () => {
    let res = await get(`/transactions?agentId=${fx.seller2.id}`, fx.buyer1);
    assert.deepEqual(res.body.data, [], 'filter only narrows the caller’s own transactions');
    res = await get(`/transactions?agentId=${fx.seller2.id}`, TEST_ADMIN_TOKEN);
    assert.deepEqual(new Set(ids(res)), new Set([fx.c.transaction.id, fx.pendingId]));
    res = await get(`/transactions?agentId=${fx.buyer2.id}`, TEST_ADMIN_TOKEN);
    assert.deepEqual(ids(res), [fx.c.transaction.id]);

    // The seller payment gate's mock check: ?orderId= by the payee.
    res = await get(`/transactions?orderId=${fx.a.order.id}`, fx.seller1);
    assert.deepEqual(ids(res), [fx.a.transaction.id]);
    assert.equal(res.body.data[0].paymentReference, fx.a.transaction.paymentReference);
    res = await get(`/transactions?orderId=${fx.a.order.id}`, fx.seller2);
    assert.deepEqual(res.body.data, []);

    res = await get('/transactions?status=confirmed', TEST_ADMIN_TOKEN);
    assert.equal(res.body.pagination.total, 3);
    res = await get('/transactions?status=failed', fx.seller1);
    assert.deepEqual(ids(res), [fx.failedId]);
    res = await get('/transactions?status=failed', fx.buyer1);
    assert.deepEqual(res.body.data, []);
    res = await get('/transactions?provider=x402', TEST_ADMIN_TOKEN);
    assert.deepEqual(new Set(ids(res)), new Set([fx.failedId, fx.pendingId]));
    res = await get('/transactions?provider=mock&status=pending', TEST_ADMIN_TOKEN);
    assert.deepEqual(res.body.data, []);
  });

  test('sorting: newest first by default; confirmedAt with nulls last in both directions', async () => {
    let res = await get('/transactions', TEST_ADMIN_TOKEN);
    const created = res.body.data.map((tx) => new Date(tx.createdAt).getTime());
    assert.deepEqual(created, [...created].sort((x, y) => y - x));

    for (const sort of ['confirmedAt', '-confirmedAt']) {
      res = await get(`/transactions?sort=${sort}`, TEST_ADMIN_TOKEN);
      const confirmed = res.body.data.map((tx) => tx.confirmedAt);
      assert.deepEqual(confirmed.slice(3), [null, null], sort);
      const times = confirmed.slice(0, 3).map((t) => new Date(t).getTime());
      const expected = [...times].sort((x, y) => (sort === 'confirmedAt' ? x - y : y - x));
      assert.deepEqual(times, expected, sort);
    }
    res = await get('/transactions?sort=createdAt', TEST_ADMIN_TOKEN);
    assert.equal(res.body.data[0].id, fx.a.transaction.id);
  });

  test('pagination: limit, offset and total', async () => {
    const all = ids(await get('/transactions?sort=createdAt&limit=100', TEST_ADMIN_TOKEN));
    const page1 = await get('/transactions?sort=createdAt&limit=2', TEST_ADMIN_TOKEN);
    const page2 = await get('/transactions?sort=createdAt&limit=2&offset=2', TEST_ADMIN_TOKEN);
    const page3 = await get('/transactions?sort=createdAt&limit=2&offset=4', TEST_ADMIN_TOKEN);
    assert.deepEqual(page1.body.pagination, { limit: 2, offset: 0, total: 5 });
    assert.deepEqual(page2.body.pagination, { limit: 2, offset: 2, total: 5 });
    assert.deepEqual([...ids(page1), ...ids(page2), ...ids(page3)], all);
    assert.equal(page3.body.data.length, 1);
    const beyond = await get('/transactions?offset=50', TEST_ADMIN_TOKEN);
    assert.deepEqual(beyond.body.data, []);
    assert.equal(beyond.body.pagination.total, 5);
  });

  test('invalid query parameters 400; anonymous and invalid credentials 401', async () => {
    for (const qs of ['status=paid', 'provider=paypal', 'agentId=x', 'orderId=1', 'sort=amount', 'limit=0', 'limit=101', 'offset=-1']) {
      const res = await get(`/transactions?${qs}`, fx.buyer1);
      assert.equal(res.status, 400, qs);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    }
    assert.equal((await get('/transactions')).status, 401);
    assert.equal((await get('/transactions', 'asm_invalid')).status, 401);
  });
});

describe('read-only', () => {
  test('there are no write routes on /transactions', async () => {
    const before = (await pool.query('SELECT count(*)::int AS n, max(updated_at) AS u FROM transactions')).rows[0];
    for (const [method, path] of [
      ['POST', '/transactions'],
      ['PUT', `/transactions/${fx.a.transaction.id}`],
      ['PATCH', `/transactions/${fx.a.transaction.id}`],
      ['DELETE', `/transactions/${fx.a.transaction.id}`],
    ]) {
      const res = await client.call(method, path, { token: TEST_ADMIN_TOKEN, body: method === 'DELETE' ? undefined : { status: 'failed' } });
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.equal(res.body.error.code, 'NOT_FOUND');
    }
    const afterRow = (await pool.query('SELECT count(*)::int AS n, max(updated_at) AS u FROM transactions')).rows[0];
    assert.deepEqual(afterRow, before);
  });

  test('reading never changes a transaction', async () => {
    const beforeRow = (await pool.query('SELECT * FROM transactions WHERE id = $1', [fx.pendingId])).rows[0];
    await get(`/transactions/${fx.pendingId}`, TEST_ADMIN_TOKEN);
    await get('/transactions', TEST_ADMIN_TOKEN);
    const afterRow = (await pool.query('SELECT * FROM transactions WHERE id = $1', [fx.pendingId])).rows[0];
    assert.deepEqual(afterRow, beforeRow);
  });
});
