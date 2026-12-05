// End-to-end marketplace lifecycle (Step 9, PRD.md §13 P0 criteria 1–11,
// PAYMENT_PROVIDER=mock). One buyer and two sellers are scripted through the
// real HTTP API of a backend running on the TEST database. The seller payment
// gate is the test-only stand-in from helpers/sellerGate.js (the real gate is
// built with the seller agents). Mock settlements are simulated; no value moves.
//
// Isolation: the test database is rebuilt from migrations before the run, so
// repeated runs always start from the same empty state. Time-based steps use
// real (short) deadlines; nothing is shifted with SQL.
import './helpers/testEnv.js';
import './helpers/e2eEnv.js';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { pool, closePool } from '../src/config/db.js';
import { hashApiKey } from '../src/utils/apiKeys.js';
import { startTestServer } from './helpers/server.js';
import { resetTestDatabase } from './helpers/db.js';
import { createApiClient } from './helpers/api.js';
import { startSellerGate } from './helpers/sellerGate.js';
import { inSeconds, sha256 } from './helpers/marketplace.js';

let server;
let client;
const gates = {};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sleepUntil = (iso, marginMs = 300) => sleep(Math.max(0, new Date(iso).getTime() - Date.now() + marginMs));
const call = (method, path, agent, body) => client.call(method, path, { token: agent?.apiKey, body });

before(async () => {
  await resetTestDatabase();
  server = await startTestServer(createApp());
  client = createApiClient(server.baseUrl);
  gates.A = await startSellerGate(server.baseUrl);
  gates.B = await startSellerGate(server.baseUrl);
});

after(async () => {
  await gates.A?.close();
  await gates.B?.close();
  await server?.close();
  await closePool();
});

// --- seller-side helpers (what a seller agent computes in code) ----------------------

// Correct answer for the capability-test dataset ("region,value" CSV).
function solveCapabilityTest(content) {
  const groups = {};
  for (const line of content.trim().split('\n').slice(1)) {
    const [region, value] = line.split(',');
    (groups[region] ??= []).push(Number(value));
  }
  const result = {};
  for (const [region, values] of Object.entries(groups)) {
    values.sort((a, b) => a - b);
    const n = values.length;
    result[region] = {
      count: n,
      mean: Number((values.reduce((sum, v) => sum + v, 0) / n).toFixed(2)),
      median: n % 2 === 1 ? values[(n - 1) / 2] : (values[n / 2 - 1] + values[n / 2]) / 2,
      min: values[0],
      max: values[n - 1],
    };
  }
  return result;
}

// A deliberately wrong answer (every statistic off by 1000).
function wrongAnswer(content) {
  const result = solveCapabilityTest(content);
  for (const stats of Object.values(result)) {
    for (const key of ['mean', 'median', 'min', 'max']) stats[key] += 1000;
  }
  return result;
}

async function takeCapabilityTest(seller, answer) {
  const issued = await call('POST', `/agents/${seller.id}/capability-tests`, seller, { serviceType: 'data_analysis' });
  assert.equal(issued.status, 201, issued.raw);
  const res = await call('POST', `/agents/${seller.id}/capability-tests/${issued.body.data.id}/submissions`, seller, {
    result: answer(issued.body.data.dataset.content),
  });
  assert.equal(res.status, 200, res.raw);
  return res.body.data;
}

// The deliverable: fixed, deterministic JSON so its hash is stable across runs.
const DELIVERABLE = JSON.stringify({
  orderRef: 'e2e-run-1',
  results: [
    { region: 'north', mean: 12.5, median: 12, summary: 'North is stable.' },
    { region: 'south', mean: 9.25, median: 9, summary: 'South trails north.' },
  ],
});

// --- buyer-side helpers (deterministic fallback, no LLM) -----------------------------

// Bid score in [0, 1]: 70 % price (vs. the budget), 30 % speed (vs. the slowest bid).
// Computed with integer cents so no money value becomes a float.
function scoreBids(bids, maxBudget) {
  const cents = (amount) => Number(amount.replace('.', ''));
  const slowest = Math.max(...bids.map((b) => b.estDeliverySeconds));
  return bids
    .map((bid) => {
      const price = 1 - cents(bid.price) / cents(maxBudget);
      const speed = 1 - bid.estDeliverySeconds / (slowest * 2);
      return { bid, score: Math.round((0.7 * price + 0.3 * speed) * 1000) / 1000 };
    })
    .sort((a, b) => b.score - a.score || a.bid.id.localeCompare(b.bid.id));
}

// Buyer's checks after retrieval (CLAUDE.md §7): hash, format, required fields.
function verifyDeliverable(content, order, requiredFields) {
  const hashMatches = sha256(content) === order.deliverableHash;
  let parsed = null;
  try {
    parsed = JSON.parse(content);
  } catch {
    // formatValid stays false
  }
  const formatValid = Array.isArray(parsed?.results);
  const requiredFieldsPresent = formatValid && parsed.results.every((row) => requiredFields.every((f) => f in row));
  return { hashMatches, formatValid, requiredFieldsPresent };
}

// --- the scripted run -----------------------------------------------------------

describe('end-to-end marketplace lifecycle (mock payment)', () => {
  const s = {}; // state shared by the steps, in order

  test('criterion 1: GET /health returns 200', async () => {
    const res = await client.call('GET', '/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
  });

  test('criterion 2: buyer, Seller A and Seller B register; only key hashes are stored', async () => {
    s.buyer = await client.registerAgent('buyer', { name: 'E2E Buyer' });
    s.A = await client.registerAgent('seller', { name: 'E2E Seller A', endpointUrl: gates.A.url });
    s.B = await client.registerAgent('seller', { name: 'E2E Seller B', endpointUrl: gates.B.url });
    gates.A.setSellerKey(s.A.apiKey);
    gates.B.setSellerKey(s.B.apiKey);

    for (const agent of [s.buyer, s.A, s.B]) {
      assert.match(agent.apiKey, /^asm_/);
      const row = (await pool.query('SELECT * FROM agents WHERE id = $1', [agent.id])).rows[0];
      assert.equal(row.api_key_hash, hashApiKey(agent.apiKey));
      assert.ok(!JSON.stringify(row).includes(agent.apiKey), 'the plaintext key must not be stored');
      const profile = await client.call('GET', `/agents/${agent.id}`);
      assert.equal(profile.status, 200);
      assert.ok(!profile.raw.includes(agent.apiKey) && !profile.raw.includes(row.api_key_hash));
    }
    assert.equal(s.A.status, 'pending_test');
    assert.equal(s.B.status, 'pending_test');
  });

  test('criterion 3 (part 1): Seller A passes first try; Seller B fails and stays pending_test', async () => {
    const a = await takeCapabilityTest(s.A, solveCapabilityTest);
    assert.equal(a.test.passed, true);
    assert.equal(a.agentStatus, 'active');

    const b = await takeCapabilityTest(s.B, wrongAnswer);
    assert.equal(b.test.passed, false);
    assert.equal(b.agentStatus, 'pending_test');
  });

  test('criterion 4 (part 1): Seller A publishes a service; pending Seller B cannot', async () => {
    const service = (seller, basePrice, est) =>
      call('POST', '/services', seller, {
        serviceType: 'data_analysis',
        title: `${seller.name} regional statistics`,
        basePrice,
        currency: 'HBAR',
        estDeliverySeconds: est,
      });
    let res = await service(s.A, '6.00', 120);
    assert.equal(res.status, 201, res.raw);
    s.serviceA = res.body.data;

    res = await service(s.B, '8.00', 60);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'AGENT_NOT_ACTIVE');
    s.service = service;
  });

  test('step 4: the buyer creates a task from a brief', async () => {
    s.taskBody = {
      clientReference: 'e2e-task-1',
      serviceType: 'data_analysis',
      title: 'Regional sales statistics',
      description: 'Per-region mean and median with a one-line summary.',
      inputSpec: {
        sources: ['https://example.org/allowed-dataset.csv'],
        outputFormat: 'json',
        requiredFields: ['region', 'mean', 'median', 'summary'],
      },
      maxBudget: '10.00',
      currency: 'HBAR',
      biddingDeadline: inSeconds(4),
      awardDeadline: inSeconds(120),
      deliveryDeadline: inSeconds(3600),
    };
    const res = await call('POST', '/tasks', s.buyer, s.taskBody);
    assert.equal(res.status, 201, res.raw);
    s.task = res.body.data;
    assert.equal(s.task.status, 'open');

    const retry = await call('POST', '/tasks', s.buyer, s.taskBody);
    assert.equal(retry.status, 200, 'criterion 10: same clientReference + payload returns 200');
    assert.equal(retry.body.data.id, s.task.id);
  });

  test('criterion 3 (part 2): pending Seller B gets 403 when bidding, then passes on the second attempt', async () => {
    let res = await call('POST', `/tasks/${s.task.id}/bids`, s.B, { price: '8.00', currency: 'HBAR', estDeliverySeconds: 60 });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'AGENT_NOT_ACTIVE');

    const b = await takeCapabilityTest(s.B, solveCapabilityTest);
    assert.equal(b.test.passed, true);
    assert.equal(b.agentStatus, 'active');

    res = await s.service(s.B, '8.00', 60);
    assert.equal(res.status, 201, res.raw);
    s.serviceB = res.body.data;
  });

  test('criterion 4 (part 2): each seller has a published service', async () => {
    const res = await client.call('GET', '/services?serviceType=data_analysis');
    assert.equal(res.status, 200);
    const sellers = new Set(res.body.data.map((svc) => svc.sellerId));
    assert.ok(sellers.has(s.A.id) && sellers.has(s.B.id));
  });

  test('criterion 5: both sellers discover the task and bid; over-budget bid gets 400', async () => {
    for (const seller of [s.A, s.B]) {
      const res = await call('GET', '/tasks?status=open&serviceType=data_analysis', seller);
      assert.equal(res.status, 200);
      assert.ok(res.body.data.some((task) => task.id === s.task.id), `${seller.name} discovers the task`);
    }

    let res = await call('POST', `/tasks/${s.task.id}/bids`, s.B, { price: '12.00', currency: 'HBAR', estDeliverySeconds: 60 });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'BID_EXCEEDS_BUDGET');

    s.bidBodyA = { serviceId: s.serviceA.id, price: '6.00', currency: 'HBAR', estDeliverySeconds: 120, message: 'JSON + summary.' };
    res = await call('POST', `/tasks/${s.task.id}/bids`, s.A, s.bidBodyA);
    assert.equal(res.status, 201, res.raw);
    s.bidA = res.body.data;

    res = await call('POST', `/tasks/${s.task.id}/bids`, s.B, {
      serviceId: s.serviceB.id, price: '8.00', currency: 'HBAR', estDeliverySeconds: 60,
    });
    assert.equal(res.status, 201, res.raw);
    s.bidB = res.body.data;

    res = await call('POST', `/tasks/${s.task.id}/bids`, s.A, s.bidBodyA);
    assert.equal(res.status, 200, 'criterion 10: repeating the same bid returns 200');
    assert.equal(res.body.data.id, s.bidA.id);

    res = await call('GET', `/tasks/${s.task.id}/bids`, s.buyer);
    assert.equal(res.status, 409, 'the buyer cannot see bids while bidding is open');
    assert.equal(res.body.error.code, 'BIDDING_STILL_OPEN');
  });

  test('criterion 6: after biddingDeadline the task is bidding_closed', async () => {
    await sleepUntil(s.task.biddingDeadline);

    const res = await call('GET', `/tasks/${s.task.id}`, s.buyer);
    assert.equal(res.body.data.status, 'bidding_closed');
    assert.equal(res.body.data.bidCount, 2);
  });

  test('criterion 6: the buyer scores the bids (fallback) and accepts one before awardDeadline', async () => {
    const res = await call('GET', `/tasks/${s.task.id}/bids`, s.buyer);
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.data.length, 2);

    const ranked = scoreBids(res.body.data, s.task.maxBudget);
    assert.equal(ranked[0].bid.id, s.bidA.id, 'Seller A (cheaper) wins under the fixed weights');
    s.rationale = `Fallback scoring (no LLM): ${ranked.map((r) => `${r.bid.sellerId}=${r.score}`).join(', ')}`;

    s.orderBody = { bidId: ranked[0].bid.id, selectionRationale: s.rationale };
    const order = await call('POST', '/orders', s.buyer, s.orderBody);
    assert.equal(order.status, 201, order.raw);
    s.order = order.body.data;
    assert.equal(s.order.status, 'created');
    assert.equal(s.order.sellerId, s.A.id);
    assert.equal(s.order.agreedPrice, '6.00');
    assert.equal(s.order.selectionRationale, s.rationale);

    const task = await call('GET', `/tasks/${s.task.id}`, s.buyer);
    assert.equal(task.body.data.status, 'awarded');
    const bids = await call('GET', `/tasks/${s.task.id}/bids`, s.buyer);
    const statusOf = Object.fromEntries(bids.body.data.map((b) => [b.id, b.status]));
    assert.deepEqual(statusOf, { [s.bidA.id]: 'accepted', [s.bidB.id]: 'rejected' });
  });

  test('criterion 10: repeating the award returns 200; awarding the other bid returns 409', async () => {
    let res = await call('POST', '/orders', s.buyer, s.orderBody);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.id, s.order.id);

    res = await call('POST', '/orders', s.buyer, { bidId: s.bidB.id });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'INVALID_STATE_TRANSITION');
  });

  test('criterion 7: Seller A moves the order to in_progress, then delivered (URL + SHA-256)', async () => {
    let res = await call('POST', `/orders/${s.order.id}/delivery`, s.A, {
      deliverableUrl: `${gates.A.url}/deliverables/${s.order.id}`,
      deliverableHash: sha256(DELIVERABLE),
    });
    assert.equal(res.status, 409, 'criterion 10: delivery before start is an invalid transition');

    res = await call('POST', `/orders/${s.order.id}/start`, s.B);
    assert.equal(res.status, 403, 'only the order seller can start it');

    res = await call('POST', `/orders/${s.order.id}/start`, s.A);
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.data.status, 'in_progress');
    res = await call('POST', `/orders/${s.order.id}/start`, s.A);
    assert.equal(res.status, 200, 'criterion 10: repeating start returns 200');

    gates.A.publish(s.order.id, DELIVERABLE); // the seller stores its result behind its gate
    s.deliveryBody = { deliverableUrl: `${gates.A.url}/deliverables/${s.order.id}`, deliverableHash: sha256(DELIVERABLE) };
    res = await call('POST', `/orders/${s.order.id}/delivery`, s.A, s.deliveryBody);
    assert.equal(res.status, 200, res.raw);
    s.order = res.body.data;
    assert.equal(s.order.status, 'delivered');
    assert.equal(s.order.deliverableHash, s.deliveryBody.deliverableHash);
    assert.equal(s.order.deliveredLate, false);
    assert.ok(s.order.paymentDueAt);

    res = await call('POST', `/orders/${s.order.id}/delivery`, s.A, s.deliveryBody);
    assert.equal(res.status, 200, 'criterion 10: repeating the same delivery returns 200');
    res = await call('POST', `/orders/${s.order.id}/delivery`, s.A, { ...s.deliveryBody, deliverableHash: sha256('other') });
    assert.equal(res.status, 409, 'the committed hash cannot change');
  });

  test('criterion 8: first retrieval returns 402; the buyer checks the terms and pays (mock)', async () => {
    let gate = await fetch(s.order.deliverableUrl);
    assert.equal(gate.status, 402);
    const terms = await gate.json();
    // Checks before paying (CLAUDE.md §7): amount, currency, order ID, recipient.
    assert.deepEqual(terms, {
      provider: 'mock', orderId: s.order.id, amount: s.order.agreedPrice, currency: s.order.currency, payTo: s.order.sellerId,
    });

    const res = await call('POST', `/orders/${s.order.id}/payment`, s.buyer, { provider: 'mock' });
    assert.equal(res.status, 201, res.raw);
    assert.equal(res.body.data.order.status, 'paid');
    s.transaction = res.body.data.transaction;
    assert.equal(s.transaction.status, 'confirmed');
    assert.equal(s.transaction.provider, 'mock');
    assert.equal(s.transaction.network, 'mock');
    assert.equal(s.transaction.amount, '6.00');
    assert.equal(s.transaction.payerId, s.buyer.id);
    assert.equal(s.transaction.payeeId, s.A.id);

    // Retry with the payment reference: 200 with the content, no second transaction.
    gate = await fetch(s.order.deliverableUrl, { headers: { 'x-payment-reference': s.transaction.paymentReference } });
    assert.equal(gate.status, 200);
    s.content = await gate.text();
    assert.equal(s.content, DELIVERABLE);

    const again = await call('POST', `/orders/${s.order.id}/payment`, s.buyer, { provider: 'mock' });
    assert.equal(again.status, 200, 'criterion 10: repeating the payment returns the same transaction');
    assert.equal(again.body.data.transaction.id, s.transaction.id);

    gate = await fetch(s.order.deliverableUrl);
    assert.equal(gate.status, 403, 'never a second 402 once the order is paid');

    const list = await call('GET', `/transactions?orderId=${s.order.id}`, s.buyer);
    assert.equal(list.body.pagination.total, 1, 'exactly one transaction for the order');
  });

  test('criterion 9: the buyer verifies the deliverable and rates; the order is completed', async () => {
    const checks = verifyDeliverable(s.content, s.order, s.taskBody.inputSpec.requiredFields);
    assert.deepEqual(checks, { hashMatches: true, formatValid: true, requiredFieldsPresent: true });

    s.verifyBody = { passed: true, checks, rating: 5, comment: 'Accurate and on time.' };
    const res = await call('POST', `/orders/${s.order.id}/verification`, s.buyer, s.verifyBody);
    assert.equal(res.status, 200, res.raw);
    const { order, review } = res.body.data;
    assert.equal(order.status, 'completed');
    assert.equal(order.verificationPassed, true);
    assert.equal(order.autoCompleted, false);
    assert.deepEqual(
      { reviewerId: review.reviewerId, revieweeId: review.revieweeId, rating: review.rating },
      { reviewerId: s.buyer.id, revieweeId: s.A.id, rating: 5 },
    );

    const retry = await call('POST', `/orders/${s.order.id}/verification`, s.buyer, s.verifyBody);
    assert.equal(retry.status, 200, 'criterion 10: repeating the verification returns 200');
    assert.equal(retry.body.data.review.id, review.id);
  });

  test('criterion 9: transaction history and reputation are recorded', async () => {
    const order = await call('GET', `/orders/${s.order.id}`, s.buyer);
    assert.equal(order.body.data.status, 'completed');
    assert.deepEqual(order.body.data.transactions.map((tx) => tx.id), [s.transaction.id]);
    assert.equal(order.body.data.review.rating, 5);

    for (const agent of [s.buyer, s.A]) {
      const byId = await call('GET', `/transactions/${s.transaction.id}`, agent);
      assert.equal(byId.status, 200);
      assert.deepEqual(byId.body.data, s.transaction);
      const list = await call('GET', '/transactions', agent);
      assert.deepEqual(list.body.data.map((tx) => tx.id), [s.transaction.id]);
    }
    const outsider = await call('GET', `/transactions/${s.transaction.id}`, s.B);
    assert.equal(outsider.status, 403);
    assert.equal((await call('GET', '/transactions', s.B)).body.pagination.total, 0);

    const repA = (await client.call('GET', `/agents/${s.A.id}`)).body.data.reputation;
    assert.deepEqual(
      { ...repA, capabilityTestScore: undefined },
      {
        score: '100.00', completionRate: '1.00', onTimeRate: '1.00', averageRating: '5.00',
        completedOrders: 1, verificationFailedOrders: 0, failedOrders: 0, ratingsCount: 1, capabilityTestScore: undefined,
      },
    );
    const repB = (await client.call('GET', `/agents/${s.B.id}`)).body.data.reputation;
    assert.equal(repB.score, null, 'the losing seller has no rated orders yet');
    assert.equal(repB.completedOrders, 0);
  });

  test('criterion 10: invalid state changes on the completed order return 409', async () => {
    const attempts = [
      ['POST', `/orders/${s.order.id}/start`, s.A, undefined],
      ['POST', `/orders/${s.order.id}/delivery`, s.A, { ...s.deliveryBody, deliverableHash: sha256('x') }],
      ['POST', `/orders/${s.order.id}/verification`, s.buyer, { ...s.verifyBody, rating: 3 }],
    ];
    for (const [method, path, agent, body] of attempts) {
      const res = await call(method, path, agent, body);
      assert.equal(res.status, 409, `${path} -> ${res.raw}`);
    }
  });

  test('criterion 11: a seller that does not deliver in the grace period fails (DELIVERY_TIMEOUT)', async () => {
    const res = await call('POST', '/tasks', s.buyer, {
      ...s.taskBody,
      clientReference: 'e2e-task-2',
      title: 'Second run: no delivery',
      biddingDeadline: inSeconds(2),
      awardDeadline: inSeconds(120),
    });
    assert.equal(res.status, 201, res.raw);
    const task = res.body.data;

    const bid = await call('POST', `/tasks/${task.id}/bids`, s.A, { price: '5.00', currency: 'HBAR', estDeliverySeconds: 1 });
    assert.equal(bid.status, 201, bid.raw);
    await sleepUntil(task.biddingDeadline);

    // Criterion 5: Seller B did not bid on this task; its late bid is refused.
    const lateBid = await call('POST', `/tasks/${task.id}/bids`, s.B, { price: '4.00', currency: 'HBAR', estDeliverySeconds: 1 });
    assert.equal(lateBid.status, 409);
    assert.equal(lateBid.body.error.code, 'BIDDING_CLOSED');

    const created = await call('POST', '/orders', s.buyer, { bidId: bid.body.data.id });
    assert.equal(created.status, 201, created.raw);
    const order = created.body.data;
    assert.equal(order.status, 'created');

    // Seller A never starts or delivers (SIMULATE_NO_DELIVERY behaviour).
    // Grace = deliveryDueAt + ORDER_DELIVERY_GRACE_SECONDS (1 s in this test).
    await sleepUntil(order.deliveryDueAt, 1500);

    const failed = await call('GET', `/orders/${order.id}`, s.buyer);
    assert.equal(failed.body.data.status, 'failed');
    assert.equal(failed.body.data.failureReason, 'DELIVERY_TIMEOUT');

    const late = await call('POST', `/orders/${order.id}/delivery`, s.A, {
      deliverableUrl: `${gates.A.url}/deliverables/${order.id}`, deliverableHash: sha256(DELIVERABLE),
    });
    assert.equal(late.status, 409, 'a failed order cannot be delivered');
    const pay = await call('POST', `/orders/${order.id}/payment`, s.buyer, { provider: 'mock' });
    assert.equal(pay.status, 409, 'a failed order cannot be paid');

    const repA = (await client.call('GET', `/agents/${s.A.id}`)).body.data.reputation;
    assert.equal(repA.completionRate, '0.50', 'completion rate went down from 1.00');
    assert.equal(repA.failedOrders, 1);
    assert.equal(repA.score, '80.00');

    const txs = await call('GET', `/transactions?orderId=${order.id}`, s.buyer);
    assert.equal(txs.body.pagination.total, 0, 'no transaction for an undelivered order');
  });
});
