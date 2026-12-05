import { TEST_ADMIN_TOKEN } from './helpers/testEnv.js';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { pool, closePool } from '../src/config/db.js';
import { compareMoney } from '../src/utils/money.js';
import { startTestServer } from './helpers/server.js';
import { resetTestDatabase } from './helpers/db.js';
import { createApiClient } from './helpers/api.js';
import {
  endAwardWindow,
  endBidding,
  marketplace,
  rawTaskStatus,
  setAgentStatus,
  validBid,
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

const postBid = (agent, taskId, body) => client.call('POST', `/tasks/${taskId}/bids`, { token: agent?.apiKey, body });
const getBids = (token, taskId, qs = '') => client.call('GET', `/tasks/${taskId}/bids${qs}`, { token });

test('compareMoney compares decimal strings without floats', () => {
  assert.equal(compareMoney('10', '10.00000000'), 0);
  assert.equal(compareMoney('10.00000001', '10'), 1);
  assert.equal(compareMoney('9.99999999', '10'), -1);
  assert.equal(compareMoney('100', '99.99'), 1);
  assert.equal(compareMoney('0.1', '0.09'), 1);
  assert.equal(compareMoney('007.5', '7.50'), 0);
});

describe('POST /tasks/:taskId/bids', () => {
  let buyer;
  let task;

  before(async () => {
    buyer = await m.buyer();
    task = await m.createTask(buyer);
  });

  test('an active seller bids: 201, pending, fields returned, no seller block; bidCount increases', async () => {
    const seller = await m.activeSeller();
    const res = await postBid(seller, task.id, validBid({ price: '7.5' }));
    assert.equal(res.status, 201, res.raw);
    const bid = res.body.data;
    assert.equal(bid.taskId, task.id);
    assert.equal(bid.sellerId, seller.id);
    assert.equal(bid.serviceId, null);
    assert.equal(bid.price, '7.50');
    assert.equal(bid.currency, 'HBAR');
    assert.equal(bid.estDeliverySeconds, 90);
    assert.equal(bid.message, 'Can deliver JSON + summary.');
    assert.equal(bid.status, 'pending');
    assert.equal(bid.seller, undefined);
    assert.ok(bid.createdAt && bid.updatedAt);
    const t = await client.call('GET', `/tasks/${task.id}`);
    assert.ok(t.body.data.bidCount >= 1);
  });

  test('price equal to maxBudget is accepted; above it is 400 BID_EXCEEDS_BUDGET', async () => {
    const ok = await postBid(await m.activeSeller(), task.id, validBid({ price: '10.00000000' }));
    assert.equal(ok.status, 201, ok.raw);
    const over = await postBid(await m.activeSeller(), task.id, validBid({ price: '10.00000001' }));
    assert.equal(over.status, 400);
    assert.equal(over.body.error.code, 'BID_EXCEEDS_BUDGET');
    assert.equal(over.body.error.details.maxBudget, '10.00');
  });

  test('a different currency is 400 CURRENCY_MISMATCH', async () => {
    const res = await postBid(await m.activeSeller(), task.id, validBid({ currency: 'USDC' }));
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'CURRENCY_MISMATCH');
  });

  test('safe retry: same payload 200 with the same bid; different payload 409 DUPLICATE_RESOURCE', async () => {
    const seller = await m.activeSeller();
    const first = await postBid(seller, task.id, validBid());
    assert.equal(first.status, 201);
    const same = await postBid(seller, task.id, validBid({ price: '7.50000' }));
    assert.equal(same.status, 200, same.raw);
    assert.equal(same.body.data.id, first.body.data.id);
    for (const change of [{ price: '7.00' }, { estDeliverySeconds: 91 }, { message: 'other' }, { message: null }]) {
      const res = await postBid(seller, task.id, validBid(change));
      assert.equal(res.status, 409, JSON.stringify(change));
      assert.equal(res.body.error.code, 'DUPLICATE_RESOURCE');
    }
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM bids WHERE task_id = $1 AND seller_id = $2', [
      task.id,
      seller.id,
    ]);
    assert.equal(rows[0].n, 1);
  });

  test('after biddingDeadline: new bid 409 BIDDING_CLOSED, same-payload retry still 200', async () => {
    const own = await m.createTask(buyer);
    const early = await m.activeSeller();
    const placed = await m.bid(early, own.id);
    await endBidding(own.id);

    const late = await postBid(await m.activeSeller(), own.id, validBid());
    assert.equal(late.status, 409);
    assert.equal(late.body.error.code, 'BIDDING_CLOSED');
    assert.equal(late.body.error.details.taskStatus, 'bidding_closed');
    assert.equal(await rawTaskStatus(own.id), 'bidding_closed'); // transition persisted

    const retry = await postBid(early, own.id, validBid());
    assert.equal(retry.status, 200);
    assert.equal(retry.body.data.id, placed.id);
    const changed = await postBid(early, own.id, validBid({ price: '1.00' }));
    assert.equal(changed.status, 409);
    assert.equal(changed.body.error.code, 'DUPLICATE_RESOURCE');
  });

  test('bids on an expired task are 409 BIDDING_CLOSED', async () => {
    const own = await m.createTask(buyer);
    await endAwardWindow(own.id);
    const res = await postBid(await m.activeSeller(), own.id, validBid());
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'BIDDING_CLOSED');
    assert.equal(res.body.error.details.taskStatus, 'expired');
  });

  test('closed bidding wins over budget and currency errors', async () => {
    const own = await m.createTask(buyer);
    await endBidding(own.id);
    const res = await postBid(await m.activeSeller(), own.id, validBid({ price: '99.00', currency: 'USDC' }));
    assert.equal(res.body.error.code, 'BIDDING_CLOSED');
  });

  test('serviceId: own active matching service accepted; otherwise 400 VALIDATION_ERROR on serviceId', async () => {
    const seller = await m.activeSeller();
    const other = await m.activeSeller();
    const good = await m.createService(seller);
    const wrongType = await m.createService(seller, { serviceType: 'data_cleaning' });
    const wrongCurrency = await m.createService(seller, { currency: 'USDC' });
    const inactive = await m.createService(seller);
    await client.call('PATCH', `/services/${inactive.id}`, { token: seller.apiKey, body: { isActive: false } });
    const foreign = await m.createService(other);

    for (const [label, serviceId] of [
      ['unknown', '00000000-0000-4000-8000-000000000000'],
      ["another seller's", foreign.id],
      ['inactive', inactive.id],
      ['wrong type', wrongType.id],
      ['wrong currency', wrongCurrency.id],
    ]) {
      const res = await postBid(seller, task.id, validBid({ serviceId }));
      assert.equal(res.status, 400, label);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR', label);
      assert.equal(res.body.error.details.issues[0].path, 'serviceId', label);
    }

    const res = await postBid(seller, task.id, validBid({ serviceId: good.id }));
    assert.equal(res.status, 201, res.raw);
    assert.equal(res.body.data.serviceId, good.id);
  });

  test('auth: anonymous 401, buyer 403, admin 403, pending_test seller 403 AGENT_NOT_ACTIVE, suspended 403', async () => {
    let res = await postBid(null, task.id, validBid());
    assert.equal(res.status, 401);
    res = await postBid(buyer, task.id, validBid());
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN');
    res = await client.call('POST', `/tasks/${task.id}/bids`, { token: TEST_ADMIN_TOKEN, body: validBid() });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN');
    res = await postBid(await client.registerAgent('seller'), task.id, validBid());
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'AGENT_NOT_ACTIVE');
    const suspended = await m.activeSeller();
    await setAgentStatus(suspended.id, 'suspended');
    res = await postBid(suspended, task.id, validBid());
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'AGENT_SUSPENDED');
  });

  test('unknown task 404; malformed id 400; invalid bodies 400', async () => {
    const seller = await m.activeSeller();
    let res = await postBid(seller, '00000000-0000-4000-8000-000000000000', validBid());
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'NOT_FOUND');
    res = await postBid(seller, 'not-a-uuid', validBid());
    assert.equal(res.status, 400);
    for (const change of [
      { price: 7.5 },
      { price: '0' },
      { price: '-1' },
      { currency: 'hbar' },
      { estDeliverySeconds: 0 },
      { estDeliverySeconds: 1.5 },
      { message: 'x'.repeat(2001) },
      { serviceId: 'abc' },
      { status: 'accepted' },
    ]) {
      res = await postBid(seller, task.id, validBid(change));
      assert.equal(res.status, 400, JSON.stringify(change));
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    }
  });

  test('concurrency: one seller retrying in parallel creates one bid', async () => {
    const seller = await m.activeSeller();
    const results = await Promise.all(Array.from({ length: 6 }, () => postBid(seller, task.id, validBid())));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 201]);
    assert.equal(new Set(results.map((r) => r.body.data.id)).size, 1);
  });

  test('concurrency: one seller sending different payloads in parallel gets one bid and 409s', async () => {
    const seller = await m.activeSeller();
    const prices = ['1.00', '2.00', '3.00', '4.00'];
    const results = await Promise.all(prices.map((price) => postBid(seller, task.id, validBid({ price }))));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409]);
  });

  test('concurrency: many sellers bidding at once all succeed', async () => {
    const own = await m.createTask(buyer);
    const sellers = await Promise.all(Array.from({ length: 8 }, () => m.activeSeller()));
    const results = await Promise.all(sellers.map((s) => postBid(s, own.id, validBid())));
    assert.ok(results.every((r) => r.status === 201));
    assert.equal((await client.call('GET', `/tasks/${own.id}`)).body.data.bidCount, 8);
  });
});

describe('GET /tasks/:taskId/bids', () => {
  let buyer;
  let task;
  let sellerA;
  let sellerB;
  let bidA;
  let bidB;

  before(async () => {
    buyer = await m.buyer();
    task = await m.createTask(buyer);
    sellerA = await m.activeSeller();
    sellerB = await m.activeSeller();
    bidA = await m.bid(sellerA, task.id, { price: '8.00', estDeliverySeconds: 60 });
    bidB = await m.bid(sellerB, task.id, { price: '6.00', estDeliverySeconds: 120 });
    // Seller A has a passed capability test with score 1.000 (for the seller block).
    await pool.query(
      `INSERT INTO capability_tests (agent_id, service_type, challenge, expected_result, status, score, passed, graded_at)
       VALUES ($1, 'data_analysis', '{}', '{}', 'graded', 1.000, true, now())`,
      [sellerA.id],
    );
  });

  test('the buyer gets 409 BIDDING_STILL_OPEN while the task is open', async () => {
    const res = await getBids(buyer.apiKey, task.id);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'BIDDING_STILL_OPEN');
  });

  test('a seller sees only its own bid at any time, without a seller block', async () => {
    const res = await getBids(sellerA.apiKey, task.id);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.map((b) => b.id), [bidA.id]);
    assert.equal(res.body.data[0].seller, undefined);
    assert.equal(res.body.pagination.total, 1);

    const outsider = await m.activeSeller();
    const none = await getBids(outsider.apiKey, task.id);
    assert.equal(none.status, 200);
    assert.deepEqual(none.body.data, []);
  });

  test('admin sees all bids at any time, with the seller block', async () => {
    const res = await getBids(TEST_ADMIN_TOKEN, task.id);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 2);
    assert.ok(res.body.data.every((b) => b.seller && b.seller.id === b.sellerId));
  });

  test('once bidding closes the buyer sees all bids with seller data for comparison', async () => {
    await endBidding(task.id);
    const res = await getBids(buyer.apiKey, task.id, '?sort=price');
    assert.equal(res.status, 200, res.raw);
    assert.deepEqual(res.body.data.map((b) => b.id), [bidB.id, bidA.id]);
    const a = res.body.data.find((b) => b.id === bidA.id);
    assert.deepEqual(a.seller, {
      id: sellerA.id,
      name: sellerA.name,
      reputation: { score: null, capabilityTestScore: '1' },
    });
    const b = res.body.data.find((x) => x.id === bidB.id);
    assert.equal(b.seller.reputation.capabilityTestScore, null);
    assert.equal(JSON.stringify(res.body).includes('api_key'), false);
  });

  test('sorting by estDeliverySeconds and -price, filtering by status, pagination', async () => {
    let res = await getBids(buyer.apiKey, task.id, '?sort=estDeliverySeconds');
    assert.deepEqual(res.body.data.map((b) => b.id), [bidA.id, bidB.id]);
    res = await getBids(buyer.apiKey, task.id, '?sort=-price');
    assert.deepEqual(res.body.data.map((b) => b.id), [bidA.id, bidB.id]);
    res = await getBids(buyer.apiKey, task.id, '?status=pending&limit=1');
    assert.equal(res.body.data.length, 1);
    assert.deepEqual(res.body.pagination, { limit: 1, offset: 0, total: 2 });
    res = await getBids(buyer.apiKey, task.id, '?status=rejected');
    assert.deepEqual(res.body.data, []);
  });

  test('after expiry the buyer still sees the bids, now rejected', async () => {
    await endAwardWindow(task.id);
    const res = await getBids(buyer.apiKey, task.id);
    assert.equal(res.status, 200);
    assert.ok(res.body.data.every((b) => b.status === 'rejected'));
    assert.equal(await rawTaskStatus(task.id), 'expired');
  });

  test('another buyer gets 403; anonymous 401; unknown task 404; bad query 400', async () => {
    const other = await m.buyer();
    let res = await getBids(other.apiKey, task.id);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN');
    res = await getBids(undefined, task.id);
    assert.equal(res.status, 401);
    res = await getBids(buyer.apiKey, '00000000-0000-4000-8000-000000000000');
    assert.equal(res.status, 404);
    for (const qs of ['?status=open', '?sort=title', '?limit=0']) {
      res = await getBids(buyer.apiKey, task.id, qs);
      assert.equal(res.status, 400, qs);
    }
  });
});
