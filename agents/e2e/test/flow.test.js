// Agent-to-agent marketplace flow (Step 10): the real backend on the TEST
// database plus real buyer and seller processes talking over HTTP. Each
// scenario resets the test database first. Mock payment only: settlements are
// simulated by the backend and move no value.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  brief, resetTestDatabase, sleep, startBackend, startBuyer, startSeller, testDatabaseUrl, waitUntil,
} from './helpers.js';

const dbUrl = testDatabaseUrl();
const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

// Seller A: cheaper, slower. Seller B: pricier, faster, fails its first capability test.
const SELLER_A = { MIN_PRICE: '5.00', PRICE_FACTOR: '0.60', BASE_DELIVERY_SECONDS: '40' };
const SELLER_B = { MIN_PRICE: '6.00', PRICE_FACTOR: '0.80', BASE_DELIVERY_SECONDS: '30', CAPABILITY_TEST_FAIL_FIRST: 'true' };

function dumpOnFailure(procs) {
  return (t) => {
    if (t?.passed === false) for (const p of procs()) console.error(`--- ${p.name} ---\n${p.lines.slice(-40).join('\n')}`);
  };
}

describe('buyer with two competing sellers', () => {
  let backend;
  let A;
  let B;
  let buyer;
  const procs = () => [backend, A, B, buyer].filter(Boolean);

  before(async () => {
    await resetTestDatabase(dbUrl);
    backend = await startBackend({ dbUrl });
    A = await startSeller('Seller A', { backendUrl: backend.url, env: SELLER_A });
    B = await startSeller('Seller B', { backendUrl: backend.url, env: SELLER_B });
    await A.waitFor(/service published/);
    await B.waitFor(/service published/);
  });
  after(async () => {
    for (const p of procs().reverse()) await p.stop();
  });

  test('both sellers onboard independently; Seller B fails its first capability test, then passes', async () => {
    assert.ok(B.has(/CAPABILITY_TEST_FAIL_FIRST/));
    assert.equal(B.count(/capability test failed/), 1);
    assert.equal(B.count(/capability test passed/), 1);
    assert.equal(A.count(/capability test failed/), 0);
    const agents = (await backend.api('/agents?role=seller')).data;
    assert.deepEqual(agents.map((a) => a.status).sort(), ['active', 'active']);
    assert.notEqual(A.state().agentId, B.state().agentId);
    assert.notEqual(A.state().apiKey, B.state().apiKey);
    const services = (await backend.api('/services?serviceType=data_analysis')).data;
    assert.equal(services.length, 2);
  });

  test('the buyer runs two briefs end to end; the sellers compete on the first', async (t) => {
    t.after(dumpOnFailure(procs));
    buyer = startBuyer({
      backendUrl: backend.url,
      briefs: [brief('brief-1'), brief('brief-2', { maxBudget: '5.50' })],
    });
    const { code } = await waitUntil(async () => (buyer.child.exitCode !== null ? buyer.exited : null), { timeoutMs: 60_000, label: 'buyer to finish' });
    assert.equal(code, 0);

    const outcomes = buyer.state().briefs;
    assert.equal(outcomes['brief-1'].outcome.result, 'completed');
    assert.equal(outcomes['brief-2'].outcome.result, 'completed');
    assert.ok(buyer.has(/OUTCOME brief-1: completed/));
    for (const id of ['brief-1', 'brief-2']) {
      assert.match(outcomes[id].outcome.paymentReference, /^mock_/);
      assert.equal(outcomes[id].outcome.paymentNote, 'mock settlement (simulated, no value moved)');
    }

    // Brief 1: both sellers bid; the buyer's fallback scoring picks Seller A.
    const tasks = (await backend.api('/tasks?sort=createdAt')).data;
    assert.deepEqual(tasks.map((x) => [x.clientReference, x.status]), [['brief-1', 'awarded'], ['brief-2', 'awarded']]);
    const bids1 = (await backend.api(`/tasks/${tasks[0].id}/bids`)).data;
    const bySeller = Object.fromEntries(bids1.map((b) => [b.sellerId, b]));
    assert.equal(bids1.length, 2, 'one bid per seller, no duplicates');
    assert.deepEqual([bySeller[A.state().agentId].price, bySeller[A.state().agentId].status], ['6.00', 'accepted']);
    assert.deepEqual([bySeller[B.state().agentId].price, bySeller[B.state().agentId].status], ['8.00', 'rejected']);
    assert.match(outcomes['brief-1'].orderBody.selectionRationale, /Deterministic fallback/);

    // Brief 2: budget 5.50 is below Seller B's minimum price, so only Seller A bids.
    const bids2 = (await backend.api(`/tasks/${tasks[1].id}/bids`)).data;
    assert.deepEqual(bids2.map((b) => [b.sellerId, b.price]), [[A.state().agentId, '5.00']]);
    assert.ok(B.has(/below minimum price/));

    // Orders completed, verified and paid once each through the mock provider.
    const orders = (await backend.api('/orders?sort=createdAt')).data;
    assert.deepEqual(orders.map((o) => o.status), ['completed', 'completed']);
    for (const order of orders) {
      const full = (await backend.api(`/orders/${order.id}`)).data;
      assert.equal(full.verificationPassed, true);
      assert.equal(full.review.rating, 5);
      assert.equal(full.transactions.length, 1);
      assert.deepEqual([full.transactions[0].status, full.transactions[0].provider], ['confirmed', 'mock']);
      // The stored deliverable matches the hash committed before payment.
      const bytes = readFileSync(join(A.dir, 'deliverables', `${order.id}.json`));
      assert.equal(sha256(bytes), full.deliverableHash);
    }
    const txs = (await backend.api('/transactions')).data;
    assert.equal(txs.length, 2);

    const repA = (await backend.api(`/agents/${A.state().agentId}`)).data.reputation;
    assert.deepEqual([repA.score, repA.completedOrders, repA.completionRate], ['100.00', 2, '1.00']);
    const repB = (await backend.api(`/agents/${B.state().agentId}`)).data.reputation;
    assert.equal(repB.completedOrders, 0);
  });
});

describe('seller unavailable at payment time, buyer and seller restarts', () => {
  let backend;
  let A;
  let buyer;
  const procs = () => [backend, A, buyer].filter(Boolean);

  before(async () => {
    await resetTestDatabase(dbUrl);
    backend = await startBackend({ dbUrl });
  });
  after(async () => {
    for (const p of procs().reverse()) await p.stop();
  });

  test('no payment while the gate is down; restarts do not duplicate tasks, bids, orders or payments', async (t) => {
    t.after(dumpOnFailure(procs));
    A = await startSeller('Seller A', { backendUrl: backend.url, env: SELLER_A });
    const sellerDir = A.dir;
    const sellerPort = A.port;
    await A.waitFor(/service published/);

    buyer = startBuyer({ backendUrl: backend.url, briefs: [brief('brief-r', { biddingWindowSeconds: 3 })], env: { EXIT_WHEN_DONE: 'false' } });
    const buyerDir = buyer.dir;
    await buyer.waitFor(/order created/, 20_000);
    await buyer.stop(); // buyer goes away before delivery

    await A.waitFor(/order .* delivered/, 20_000);
    await A.stop('SIGKILL'); // seller crashes after delivering

    // Buyer restarts with the same state: no new task or order; the gate is down, so it must not pay.
    buyer = startBuyer({ backendUrl: backend.url, briefs: [brief('brief-r', { biddingWindowSeconds: 3 })], dir: buyerDir, env: { EXIT_WHEN_DONE: 'true' } });
    await buyer.waitFor(/seller gate unreachable/, 15_000);
    await sleep(1000);
    assert.equal((await backend.api('/transactions')).data.length, 0, 'no payment without a 402 from the seller');
    assert.equal(buyer.count(/registered/), 0, 'the buyer reused its saved identity');

    // Seller restarts with the same state file and deliverables: no re-registration, re-bid or re-delivery.
    A = await startSeller('Seller A', { backendUrl: backend.url, env: SELLER_A, dir: sellerDir, port: sellerPort });
    const { code } = await waitUntil(async () => (buyer.child.exitCode !== null ? buyer.exited : null), { timeoutMs: 30_000, label: 'buyer to finish' });
    assert.equal(code, 0);
    assert.equal(A.count(/registered/), 0);
    assert.equal(A.count(/bid submitted/), 0);
    assert.equal(A.count(/order \S+ delivered/), 0);

    assert.equal((await backend.api('/agents')).data.length, 2, 'one buyer and one seller');
    assert.equal((await backend.api('/tasks')).data.length, 1);
    assert.equal((await backend.api('/orders')).data.length, 1);
    const [tx, ...more] = (await backend.api('/transactions')).data;
    assert.equal(more.length, 0, 'exactly one payment');
    assert.equal(tx.status, 'confirmed');
    assert.equal(buyer.state().briefs['brief-r'].outcome.result, 'completed');
  });
});

describe('seller that never delivers (DELIVERY_TIMEOUT)', () => {
  let backend;
  let A;
  let buyer;
  const procs = () => [backend, A, buyer].filter(Boolean);

  before(async () => {
    await resetTestDatabase(dbUrl);
    backend = await startBackend({ dbUrl, env: { ORDER_DELIVERY_GRACE_SECONDS: '2' } });
  });
  after(async () => {
    for (const p of procs().reverse()) await p.stop();
  });

  test('the order fails, nothing is paid, the buyer reports it and the completion rate drops', async (t) => {
    t.after(dumpOnFailure(procs));
    A = await startSeller('Seller A', { backendUrl: backend.url, env: { ...SELLER_A, BASE_DELIVERY_SECONDS: '1', SIMULATE_NO_DELIVERY: 'true' } });
    await A.waitFor(/service published/);
    buyer = startBuyer({ backendUrl: backend.url, briefs: [brief('brief-t', { biddingWindowSeconds: 3 })] });
    const { code } = await waitUntil(async () => (buyer.child.exitCode !== null ? buyer.exited : null), { timeoutMs: 30_000, label: 'buyer to finish' });
    assert.equal(code, 0);

    const outcome = buyer.state().briefs['brief-t'].outcome;
    assert.deepEqual([outcome.result, outcome.failureReason, outcome.paymentNote], ['failed', 'DELIVERY_TIMEOUT', 'not paid']);
    assert.ok(A.has(/SIMULATE_NO_DELIVERY/));
    assert.equal((await backend.api('/transactions')).data.length, 0);
    const rep = (await backend.api(`/agents/${A.state().agentId}`)).data.reputation;
    assert.deepEqual([rep.failedOrders, rep.completionRate], [1, '0.00']);
  });
});

describe('invalid credentials', () => {
  let backend;
  let A;
  const procs = () => [backend, A].filter(Boolean);

  before(async () => {
    await resetTestDatabase(dbUrl);
    backend = await startBackend({ dbUrl });
  });
  after(async () => {
    for (const p of procs().reverse()) await p.stop();
  });

  // Regression: the request that got the 401 used to be retried with the old
  // agent ID in its path, so the seller believed it was active and was stuck
  // on 403 AGENT_NOT_ACTIVE under its new identity.
  test('a seller whose key is rejected registers again and fully re-onboards', async (t) => {
    t.after(dumpOnFailure(procs));
    A = await startSeller('Seller A', { backendUrl: backend.url, env: SELLER_A });
    await A.waitFor(/service published/);
    await A.stop();
    const old = A.state();
    writeFileSync(join(A.dir, 'state.json'), JSON.stringify({ ...old, apiKey: `asm_${'x'.repeat(43)}` }));

    A = await startSeller('Seller A', { backendUrl: backend.url, env: SELLER_A, dir: A.dir, port: A.port });
    await A.waitFor(/service published/, 20_000);
    assert.ok(A.has(/API key rejected \(401\)/));
    assert.notEqual(A.state().agentId, old.agentId);
    assert.equal(A.count(/AGENT_NOT_ACTIVE/), 0);
    const agent = (await backend.api(`/agents/${A.state().agentId}`)).data;
    assert.equal(agent.status, 'active');
  });
});
