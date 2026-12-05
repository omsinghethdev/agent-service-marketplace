// Seller agent behaviour with a fake backend: API client retries, payment
// gate rules (ARCHITECTURE.md §5.3), and the loop's duplicate protection.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSellerConfig } from '../src/config.js';
import { createDeliverableStore, sha256 } from '../src/deliverables.js';
import { createGateServer, gateDecision } from '../src/gate.js';
import { ApiError, createBackendClient } from '../src/lib/api.js';
import { createStateStore } from '../src/lib/state.js';
import { createSeller, initialSellerState } from '../src/seller.js';

// Temporary directories created by these tests; removed when the file finishes.
const tmpDirs = [];
const tmp = (prefix) => { const d = mkdtempSync(join(tmpdir(), prefix)); tmpDirs.push(d); return d; };
process.on('exit', () => tmpDirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const ORDER_ID = '11111111-2222-4333-8444-555555555555';
const SELLER = 'seller-1';
const CSV = 'region,value\nnorth,10\nnorth,20\nsouth,1\nsouth,3';

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

describe('backend client', () => {
  test('retries 5xx and network errors, not 4xx; 401 re-registers and fails the call', async () => {
    let calls = 0;
    let key = 'old';
    const backend = await listen((req, res) => {
      calls += 1;
      if (req.url === '/api/v1/flaky' && calls < 3) return json(res, 503, { error: { code: 'X', message: 'down' } });
      if (req.url === '/api/v1/flaky') return json(res, 200, { data: { ok: true } });
      if (req.url === '/api/v1/bad') return json(res, 409, { error: { code: 'BIDDING_CLOSED', message: 'closed' } });
      if (req.url === '/api/v1/auth') {
        return req.headers.authorization === 'Bearer new' ? json(res, 200, { data: 'ok' }) : json(res, 401, { error: { code: 'UNAUTHORIZED', message: 'no' } });
      }
      return json(res, 404, {});
    });
    let reRegistered = 0;
    const client = createBackendClient({
      baseUrl: backend.url, log: quiet, retryDelayMs: 1, getApiKey: () => key,
      onUnauthorized: async () => { reRegistered += 1; key = 'new'; },
    });
    assert.deepEqual((await client.get('/flaky')).data, { ok: true });
    assert.equal(calls, 3);

    calls = 0;
    await assert.rejects(client.get('/bad'), (err) => err instanceof ApiError && err.code === 'BIDDING_CLOSED' && err.status === 409);
    assert.equal(calls, 1, '4xx is not retried');

    // 401: register again, fail this call (its path may name the old identity), next call works.
    await assert.rejects(client.get('/auth'), (err) => err.code === 'REAUTHENTICATED');
    assert.equal(reRegistered, 1);
    assert.equal((await client.get('/auth')).data, 'ok');
    assert.equal(reRegistered, 1);
    await backend.close();

    const down = createBackendClient({ baseUrl: backend.url, log: quiet, retries: 1, retryDelayMs: 1, getApiKey: () => key });
    await assert.rejects(down.get('/x'), /fetch failed|ECONNREFUSED/);
  });
});

describe('payment gate rules', () => {
  const order = (over = {}) => ({
    id: ORDER_ID, sellerId: SELLER, status: 'delivered', agreedPrice: '6.00', currency: 'HBAR', transactions: [], ...over,
  });
  const paidTx = { paymentReference: 'mock_ref', status: 'confirmed', provider: 'mock', payeeId: SELLER, amount: '6.00', currency: 'HBAR' };
  const ctx = { sellerId: SELLER, hasDeliverable: true };

  test('decision table', () => {
    const d402 = gateDecision(order(), undefined, ctx);
    assert.equal(d402.status, 402);
    assert.deepEqual(d402.body, { provider: 'mock', orderId: ORDER_ID, amount: '6.00', currency: 'HBAR', payTo: SELLER });
    assert.equal(gateDecision(order(), 'mock_ref', ctx).status, 402, 'unknown reference while unpaid');
    for (const status of ['paid', 'completed', 'verification_failed']) {
      assert.equal(gateDecision(order({ status, transactions: [paidTx] }), 'mock_ref', ctx).status, 200);
      assert.equal(gateDecision(order({ status, transactions: [paidTx] }), undefined, ctx).status, 403, 'never 402 once paid');
      assert.equal(gateDecision(order({ status, transactions: [paidTx] }), 'wrong', ctx).status, 403);
    }
    for (const status of ['created', 'in_progress', 'failed', 'cancelled']) assert.equal(gateDecision(order({ status }), undefined, ctx).status, 409);
    assert.equal(gateDecision(null, undefined, ctx).status, 404);
    assert.equal(gateDecision(order({ sellerId: 'other' }), undefined, ctx).status, 404);
    assert.equal(gateDecision(order(), undefined, { ...ctx, hasDeliverable: false }).status, 404);
    for (const tx of [{ ...paidTx, amount: '5.00' }, { ...paidTx, payeeId: 'x' }, { ...paidTx, status: 'pending' }]) {
      assert.equal(gateDecision(order({ status: 'paid', transactions: [tx] }), 'mock_ref', ctx).status, 403);
    }
  });

  test('HTTP server: health, 402, 200 with reference, 503 when the backend is down', async () => {
    let backendOrder = order();
    const backend = await listen((req, res) => {
      if (req.url === `/api/v1/orders/${ORDER_ID}`) return json(res, 200, { data: backendOrder });
      return json(res, 404, { error: { code: 'NOT_FOUND', message: 'nope' } });
    });
    const store = createDeliverableStore(tmp('asm-gate-'));
    store.getOrCreate(ORDER_ID, () => '{"ok":true}');
    const client = createBackendClient({ baseUrl: backend.url, log: quiet, retries: 0, getApiKey: () => 'k' });
    const gate = createGateServer({ client, store, getAgentId: () => SELLER, log: quiet });
    await new Promise((r) => gate.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${gate.address().port}`;

    assert.deepEqual(await (await fetch(`${base}/health`)).json(), { status: 'ok', agentId: SELLER });
    assert.equal((await fetch(`${base}/deliverables/${ORDER_ID}`)).status, 402);
    assert.equal((await fetch(`${base}/deliverables/22222222-2222-4333-8444-555555555555`)).status, 404);
    backendOrder = order({ status: 'paid', transactions: [paidTx] });
    const ok = await fetch(`${base}/deliverables/${ORDER_ID}`, { headers: { 'x-payment-reference': 'mock_ref' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('x-payment-reference'), 'mock_ref');
    assert.equal(await ok.text(), '{"ok":true}');
    await backend.close();
    assert.equal((await fetch(`${base}/deliverables/${ORDER_ID}`)).status, 503, 'never 402 when the order cannot be checked');
    gate.closeAllConnections();
    gate.close();
  });
});

// Fake client: routes keyed "METHOD /path" (query string included).
function fakeClient(routes) {
  const calls = [];
  const handle = async (method, path, body) => {
    calls.push(`${method} ${path}`);
    const route = routes[`${method} ${path}`] ?? routes[`${method} ${path.split('?')[0]}`];
    if (!route) throw new Error(`unexpected ${method} ${path}`);
    const out = await route(body);
    if (out instanceof ApiError) throw out;
    return out;
  };
  return { calls, get: (p) => handle('GET', p), post: (p, b) => handle('POST', p, b) };
}

describe('seller loop', () => {
  let dir;
  before(() => { dir = tmp('asm-seller-'); });
  after(() => {});

  function setup(envOver = {}, routesOver = {}) {
    const config = loadSellerConfig({
      BACKEND_URL: 'http://backend', AGENT_NAME: 'S', PORT: '4001', PUBLIC_URL: 'http://seller.test',
      MIN_PRICE: '5.00', PRICE_FACTOR: '0.60', BASE_DELIVERY_SECONDS: '60', ...envOver,
    }, tmp('asm-seller-run-'));
    const stateStore = createStateStore(config.stateFile, initialSellerState);
    stateStore.load();
    const future = (s) => new Date(Date.now() + s * 1000).toISOString();
    const task = { id: 't1', buyerId: 'b1', status: 'open', serviceType: 'data_analysis', currency: 'HBAR', maxBudget: '10.00', biddingDeadline: future(30), deliveryDeadline: future(3600), inputSpec: { dataset: CSV, requiredFields: ['region', 'mean'] } };
    const order = { id: ORDER_ID, taskId: 't1', status: 'created', deliveryGraceUntil: future(600) };
    const state = { submissions: [], bids: 0, deliveries: [], starts: 0, agentStatus: 'pending_test' };
    const routes = {
      'POST /agents': () => ({ status: 201, data: { agent: { id: SELLER, status: 'pending_test' }, apiKey: 'asm_k' } }),
      [`GET /agents/${SELLER}`]: () => ({ data: { id: SELLER, status: state.agentStatus } }),
      [`POST /agents/${SELLER}/capability-tests`]: () => ({ data: { id: 'ct1', dataset: { content: CSV } } }),
      [`POST /agents/${SELLER}/capability-tests/ct1/submissions`]: (body) => {
        state.submissions.push(body.result);
        const passed = body.result.north.mean === 15;
        if (passed) state.agentStatus = 'active';
        return { data: { test: { passed, score: passed ? '1' : '0' }, agentStatus: state.agentStatus } };
      },
      'GET /services': () => ({ data: [] }),
      'POST /services': () => ({ status: 201, data: { id: 'svc1', basePrice: '5.00' } }),
      'GET /tasks': () => ({ data: [task] }),
      'POST /tasks/t1/bids': (body) => { state.bids += 1; state.bidBody = body; return { status: 201, data: { id: 'bid1' } }; },
      'GET /orders': () => ({ data: [] }),
      [`POST /orders/${ORDER_ID}/start`]: () => { state.starts += 1; return { data: { ...order, status: 'in_progress' } }; },
      'GET /tasks/t1': () => ({ data: task }),
      [`POST /orders/${ORDER_ID}/delivery`]: (body) => { state.deliveries.push(body); return { data: { ...order, status: 'delivered', deliveredLate: false } }; },
      ...routesOver,
    };
    const client = fakeClient(routes);
    const store = createDeliverableStore(config.deliverablesDir);
    const seller = createSeller({ config, client, stateStore, store, log: quiet });
    return { seller, client, state, routes, order, stateStore, store, config };
  }

  test('onboarding with CAPABILITY_TEST_FAIL_FIRST, service, one bid per task, one execution per order', async () => {
    const ctx = setup({ CAPABILITY_TEST_FAIL_FIRST: 'true' });
    await ctx.seller.tick(); // registers, fails the first test on purpose
    assert.equal(ctx.state.submissions.length, 1);
    assert.equal(ctx.seller.isActive(), false);
    await ctx.seller.tick(); // passes, publishes, bids
    assert.equal(ctx.state.submissions.length, 2);
    assert.equal(ctx.seller.isActive(), true);
    assert.equal(ctx.state.bids, 1);
    assert.deepEqual(ctx.state.bidBody, { serviceId: 'svc1', price: '6.00', currency: 'HBAR', estDeliverySeconds: 60, message: ctx.state.bidBody.message });

    await ctx.seller.tick();
    assert.equal(ctx.state.bids, 1, 'never bids twice on the same task');
    assert.equal(ctx.client.calls.filter((c) => c === 'POST /services').length, 1);

    // An order arrives: start, execute, deliver.
    ctx.routes['GET /orders'] = () => ({ data: [] });
    ctx.routes[`GET /orders?sellerId=${SELLER}&status=created&limit=100&sort=createdAt`] = () => ({ data: [ctx.order] });
    await ctx.seller.tick();
    assert.equal(ctx.state.starts, 1);
    assert.equal(ctx.state.deliveries.length, 1);
    const [delivery] = ctx.state.deliveries;
    assert.equal(delivery.deliverableUrl, `http://seller.test/deliverables/${ORDER_ID}`);
    assert.equal(delivery.deliverableHash, sha256(ctx.store.read(ORDER_ID)));

    // A crash after delivery but before the order list updates: the retry resends
    // the same stored bytes (same hash), which the backend answers with 200.
    await ctx.seller.tick();
    assert.equal(ctx.state.deliveries[1].deliverableHash, delivery.deliverableHash);
  });

  test('a fresh process with the same state file does not re-register or re-bid', async () => {
    const first = setup();
    first.state.agentStatus = 'active';
    await first.seller.tick();
    assert.equal(first.state.bids, 1);

    const client = fakeClient({ ...first.routes, 'POST /agents': () => assert.fail('must not register again') });
    const again = createSeller({ config: first.config, client, stateStore: createStateStore(first.config.stateFile, initialSellerState), store: first.store, log: quiet });
    await again.tick();
    assert.equal(first.state.bids, 1);
    assert.ok(!client.calls.includes('POST /tasks/t1/bids'));
    assert.ok(!client.calls.includes('POST /services'), 'service id comes from the state file');
  });

  test('refused bids are recorded and not retried; SIMULATE_NO_DELIVERY never starts orders', async () => {
    const ctx = setup({ SIMULATE_NO_DELIVERY: 'true' }, {
      'POST /tasks/t1/bids': () => new ApiError(409, 'BIDDING_CLOSED', 'closed'),
    });
    ctx.state.agentStatus = 'active';
    ctx.routes[`GET /orders?sellerId=${SELLER}&status=created&limit=100&sort=createdAt`] = () => ({ data: [ctx.order] });
    await ctx.seller.tick();
    await ctx.seller.tick();
    assert.equal(ctx.client.calls.filter((c) => c === 'POST /tasks/t1/bids').length, 1);
    assert.equal(ctx.stateStore.get().tasks.t1.reason, 'BIDDING_CLOSED');
    assert.equal(ctx.state.starts, 0);
    assert.equal(ctx.state.deliveries.length, 0);
  });
});
