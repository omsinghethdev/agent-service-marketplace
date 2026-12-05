import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTaskBody, interpretBrief, loadBriefs, validateStructuredTask } from '../src/briefs.js';
import { createBuyer, initialBuyerState } from '../src/buyer.js';
import { loadBuyerConfig, parseWeights } from '../src/config.js';
import { ApiError } from '../src/lib/api.js';
import { createStateStore } from '../src/lib/state.js';
import { checkRequirement } from '../src/payment.js';
import { chooseBid, qualityOf, scoreBids } from '../src/scoring.js';
import { sha256, verifyDeliverable } from '../src/verify.js';

// Temporary directories created by these tests; removed when the file finishes.
const tmpDirs = [];
const tmp = (prefix) => { const d = mkdtempSync(join(tmpdir(), prefix)); tmpDirs.push(d); return d; };
process.on('exit', () => tmpDirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const W = { price: 0.4, quality: 0.4, speed: 0.2 };
const ENV = { BACKEND_URL: 'http://localhost:3000', AGENT_NAME: 'Buyer T' };

describe('config', () => {
  test('defaults and validation', () => {
    const c = loadBuyerConfig(ENV, '/srv/b');
    assert.deepEqual(c.weights, W);
    assert.equal(c.tasksFile, '/srv/b/tasks.json');
    assert.equal(c.exitWhenDone, false);
    assert.equal(parseWeights('0.5,0.5,0.1'), null);
    assert.throws(() => loadBuyerConfig({ ...ENV, SCORING_WEIGHTS: '1,1,1' }), /SCORING_WEIGHTS/);
    assert.throws(() => loadBuyerConfig({ ...ENV, PAYMENT_PROVIDER: 'x402' }), /pending validation/);
    assert.throws(() => loadBuyerConfig({ ...ENV, LLM_PROVIDER: 'openai' }), /D15/);
    assert.throws(() => loadBuyerConfig({}), (e) => e.problems.length === 2);
  });
});

describe('briefs', () => {
  test('the shipped tasks.json is valid', () => {
    const briefs = loadBriefs(new URL('../tasks.json', import.meta.url).pathname);
    assert.ok(briefs.length >= 1);
    for (const b of briefs) assert.deepEqual(validateStructuredTask(b.task), [], b.id);
  });

  test('interpretation falls back to the structured fields (D15 open); invalid briefs are refused', async () => {
    const task = { serviceType: 'data_analysis', title: 'T', maxBudget: '10.00', currency: 'HBAR', biddingWindowSeconds: 10, deliveryWindowSeconds: 100 };
    assert.deepEqual(await interpretBrief({ id: 'b1', brief: 'x', task }), { task, source: 'fallback' });
    await assert.rejects(interpretBrief({ id: 'b2', brief: 'x', task: { ...task, maxBudget: 10 } }), /maxBudget/);
    // An LLM answer is used only if it validates.
    const llm = { interpretBrief: async () => ({ ...task, title: 'From LLM' }) };
    assert.equal((await interpretBrief({ id: 'b3', brief: 'x', task }, llm)).source, 'llm');
    const badLlm = { interpretBrief: async () => ({ title: 'missing fields' }) };
    assert.equal((await interpretBrief({ id: 'b4', brief: 'x', task }, badLlm)).source, 'fallback');
  });

  test('task body: deadlines from windows, clientReference = brief id', () => {
    const now = Date.parse('2026-12-05T12:00:00Z');
    const body = buildTaskBody('brief-9', { serviceType: 'data_analysis', title: 'T', maxBudget: '5.00', currency: 'HBAR', inputSpec: { dataset: 'x' }, biddingWindowSeconds: 30, awardWindowSeconds: 60, deliveryWindowSeconds: 600 }, now);
    assert.deepEqual(body, {
      clientReference: 'brief-9', serviceType: 'data_analysis', title: 'T', inputSpec: { dataset: 'x' }, maxBudget: '5.00', currency: 'HBAR',
      biddingDeadline: '2026-12-05T12:00:30.000Z', awardDeadline: '2026-12-05T12:01:30.000Z', deliveryDeadline: '2026-12-05T12:10:00.000Z',
    });
  });
});

describe('scoring (PRD.md §8.5)', () => {
  const bids = [
    { id: 'bA', sellerId: 'A', price: '6.00', estDeliverySeconds: 60, createdAt: '1' },
    { id: 'bB', sellerId: 'B', price: '8.00', estDeliverySeconds: 30, createdAt: '2' },
  ];

  test('formula with capability-test quality when there is no history', () => {
    const scored = scoreBids(bids, { A: { score: null, capabilityTestScore: '1' }, B: { score: null, capabilityTestScore: '0.9' } }, W);
    // A: 0.4·1 + 0.4·1 + 0.2·0.5 = 0.9 ; B: 0.4·0.75 + 0.4·0.9 + 0.2·1 = 0.86
    assert.deepEqual(scored.map((s) => [s.bidId, s.score]), [['bA', 0.9], ['bB', 0.86]]);
  });

  test('reputation score beats capability test; unknown quality is 0', () => {
    assert.equal(qualityOf({ score: '80.00', capabilityTestScore: '1' }), 0.8);
    assert.equal(qualityOf({ score: null, capabilityTestScore: null }), 0);
    const scored = scoreBids(bids, { A: { score: '20.00' }, B: { score: '100.00' } }, W);
    assert.equal(scored[0].bidId, 'bB');
  });

  test('ties go to the lower price', () => {
    const tie = [{ id: 'x', sellerId: 'X', price: '5.00', estDeliverySeconds: 10, createdAt: '2' }, { id: 'y', sellerId: 'Y', price: '5.00', estDeliverySeconds: 10, createdAt: '1' }];
    assert.equal(scoreBids(tie, {}, W)[0].bidId, 'y', 'then the earlier bid');
  });

  test('an LLM choice is used only if it names a received bid', () => {
    const scored = scoreBids(bids, {}, W);
    assert.equal(chooseBid(scored, { selectedBidId: 'bB', rationale: 'faster' }).choice.bidId, 'bB');
    const fallback = chooseBid(scored, { selectedBidId: 'made-up', rationale: 'x' });
    assert.equal(fallback.source, 'fallback');
    assert.equal(fallback.choice.bidId, scored[0].bidId);
    assert.match(fallback.rationale, /Deterministic fallback/);
  });
});

describe('payment and verification checks', () => {
  const order = { id: 'o1', agreedPrice: '6.00', currency: 'HBAR', sellerId: 's1', deliverableHash: '', deliveredLate: false };

  test('402 requirement must match amount, currency, order and recipient', () => {
    const ok = { provider: 'mock', orderId: 'o1', amount: '6.00', currency: 'HBAR', payTo: 's1' };
    assert.deepEqual(checkRequirement(ok, order), []);
    for (const bad of [{ amount: '60.00' }, { currency: 'USDC' }, { orderId: 'o2' }, { payTo: 'evil' }, { provider: 'x402' }]) {
      assert.equal(checkRequirement({ ...ok, ...bad }, order).length, 1, JSON.stringify(bad));
    }
    assert.ok(checkRequirement(null, order).length);
  });

  test('hash, format and required fields', () => {
    const content = Buffer.from(JSON.stringify({ orderId: 'o1', results: [{ region: 'n', mean: 1, summary: 's' }] }));
    const task = { inputSpec: { requiredFields: ['region', 'mean', 'summary'] } };
    const good = verifyDeliverable(content, { ...order, deliverableHash: sha256(content) }, task);
    assert.deepEqual(good, { passed: true, checks: { hashMatches: true, formatValid: true, requiredFieldsPresent: true }, rating: 5, regions: 1 });
    assert.equal(verifyDeliverable(content, { ...order, deliverableHash: sha256(content), deliveredLate: true }, task).rating, 4);
    const swapped = verifyDeliverable(content, { ...order, deliverableHash: sha256('other') }, task);
    assert.equal(swapped.passed, false);
    assert.equal(swapped.rating, 1);
    const missing = verifyDeliverable(content, { ...order, deliverableHash: sha256(content) }, { inputSpec: { requiredFields: ['median'] } });
    assert.deepEqual(missing.checks, { hashMatches: true, formatValid: true, requiredFieldsPresent: false });
    assert.equal(verifyDeliverable(Buffer.from('not json'), { ...order, deliverableHash: sha256('not json') }, task).checks.formatValid, false);
  });
});

// --- buyer loop with a fake backend and a fake seller gate -----------------------------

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

function scenario({ gate } = {}) {
  const content = Buffer.from(JSON.stringify({ orderId: 'o1', results: [{ region: 'north', mean: 12, median: 12, summary: 'ok' }] }));
  const world = { taskStatus: 'open', orderStatus: 'created', payments: 0, taskPosts: [], orderPosts: [], verifications: [] };
  const order = () => ({
    id: 'o1', taskId: 't1', sellerId: 'sA', status: world.orderStatus, agreedPrice: '6.00', currency: 'HBAR',
    deliverableUrl: 'http://seller.test/deliverables/o1', deliverableHash: sha256(content), deliveredLate: false,
    transactions: world.payments ? [{ status: 'confirmed', paymentReference: 'mock_ref1' }] : [],
  });
  const task = { id: 't1', inputSpec: { requiredFields: ['region', 'mean', 'median', 'summary'] }, awardDeadline: 'later' };
  const routes = {
    'POST /agents': () => ({ status: 201, data: { agent: { id: 'buyer1' }, apiKey: 'asm_b' } }),
    'POST /tasks': (body) => { world.taskPosts.push(body); return { status: world.taskPosts.length === 1 ? 201 : 200, data: { id: 't1', biddingDeadline: body.biddingDeadline } }; },
    'GET /tasks/t1': () => ({ data: { ...task, status: world.taskStatus, bidCount: 2 } }),
    'GET /tasks/t1/bids': () => ({ data: [
      { id: 'bidA', sellerId: 'sA', price: '6.00', estDeliverySeconds: 60, status: 'pending', createdAt: '1' },
      { id: 'bidB', sellerId: 'sB', price: '8.00', estDeliverySeconds: 30, status: 'pending', createdAt: '2' },
    ] }),
    'GET /agents/sA': () => ({ data: { reputation: { score: null, capabilityTestScore: '1' } } }),
    'GET /agents/sB': () => ({ data: { reputation: { score: null, capabilityTestScore: '1' } } }),
    'POST /orders': (body) => { world.orderPosts.push(body); return { status: 201, data: { id: 'o1', sellerId: 'sA', agreedPrice: '6.00' } }; },
    'GET /orders/o1': () => ({ data: order() }),
    'POST /orders/o1/payment': () => {
      world.payments += 1;
      world.orderStatus = 'paid';
      return { status: 201, data: { order: order(), transaction: { paymentReference: 'mock_ref1', amount: '6.00', currency: 'HBAR' } } };
    },
    'POST /orders/o1/verification': (body) => {
      world.verifications.push(body);
      world.orderStatus = body.passed ? 'completed' : 'verification_failed';
      const { transactions, ...withoutTransactions } = order(); // like the real API response
      return { data: { order: withoutTransactions } };
    },
  };
  // Fake seller gate implementing ARCHITECTURE.md §5.3.
  const defaultGate = async (url, { headers }) => {
    const ref = headers['x-payment-reference'];
    const respond = (status, body) => ({ status, arrayBuffer: async () => Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) });
    if (world.orderStatus === 'delivered' && !ref) return respond(402, { provider: 'mock', orderId: 'o1', amount: '6.00', currency: 'HBAR', payTo: 'sA' });
    if (ref === 'mock_ref1' && world.payments) return respond(200, content.toString());
    return respond(403, { error: { code: 'PAYMENT_REFERENCE_REQUIRED' } });
  };
  const fetchImpl = (url, opts) => (gate ?? defaultGate)(url, opts, world, defaultGate);
  const config = { ...loadBuyerConfig(ENV, tmp('asm-buyer-')), sellerTimeoutMs: 1000 };
  const stateStore = createStateStore(config.stateFile, initialBuyerState);
  stateStore.load();
  const brief = { id: 'brief-1', brief: 'analyze', task: { serviceType: 'data_analysis', title: 'T', maxBudget: '10.00', currency: 'HBAR', inputSpec: { requiredFields: ['region', 'mean', 'median', 'summary'] }, biddingWindowSeconds: 5, deliveryWindowSeconds: 600 } };
  const make = (store = stateStore) => createBuyer({ config, client: fakeClient(routes), stateStore: store, briefs: [brief], log: quiet, fetchImpl });
  return { world, routes, buyer: make(), make, stateStore, config };
}

describe('buyer loop', () => {
  test('full flow: task, award best bid, pay after 402, verify, report', async () => {
    const s = scenario();
    await s.buyer.tick(); // register + create task
    await s.buyer.tick(); // task open: wait
    assert.equal(s.world.orderPosts.length, 0, 'never awards while bidding is open');
    s.world.taskStatus = 'bidding_closed';
    await s.buyer.tick(); // score + award
    assert.equal(s.world.orderPosts[0].bidId, 'bidA');
    assert.match(s.world.orderPosts[0].selectionRationale, /Deterministic fallback/);
    s.world.taskStatus = 'awarded';
    await s.buyer.tick(); // order created: wait
    assert.equal(s.world.payments, 0, 'never pays before delivery');
    s.world.orderStatus = 'delivered';
    await s.buyer.tick(); // 402 → pay → retrieve → verify
    assert.equal(s.world.payments, 1);
    assert.deepEqual(s.world.verifications[0].checks, { hashMatches: true, formatValid: true, requiredFieldsPresent: true });
    assert.equal(s.world.verifications[0].rating, 5);
    const rec = s.stateStore.get().briefs['brief-1'];
    assert.equal(rec.phase, 'done');
    assert.equal(rec.outcome.result, 'completed');
    assert.equal(rec.outcome.paymentReference, 'mock_ref1');
    assert.equal(rec.outcome.paymentNote, 'mock settlement (simulated, no value moved)');
    assert.equal(await s.buyer.tick(), 'all_done');
  });

  test('a restart repeats the saved task and order bodies exactly (no duplicates)', async () => {
    const s = scenario();
    s.routes['POST /tasks'] = (body) => { s.world.taskPosts.push(body); return new ApiError(503, 'X', 'down'); };
    await s.buyer.tick().catch(() => {});
    s.routes['POST /tasks'] = (body) => { s.world.taskPosts.push(body); return { status: 200, data: { id: 't1' } }; };
    await s.make(createStateStore(s.config.stateFile, initialBuyerState)).tick();
    assert.equal(s.world.taskPosts.length, 2);
    assert.deepEqual(s.world.taskPosts[0], s.world.taskPosts[1], 'same clientReference and deadlines after restart');
  });

  test('never pays twice: payment succeeded but retrieval failed, then a retry', async () => {
    let failRetrieval = true;
    const s = scenario({
      gate: async (url, opts, world, defaultGate) => {
        if (opts.headers['x-payment-reference'] && failRetrieval) throw new Error('connection reset');
        return defaultGate(url, opts);
      },
    });
    Object.assign(s.world, { taskStatus: 'awarded', orderStatus: 'delivered' });
    const st = s.stateStore.get();
    Object.assign(st, { agentId: 'buyer1', apiKey: 'asm_b', backendUrl: s.config.backendUrl });
    st.briefs['brief-1'] = { phase: 'ordered', orderId: 'o1' };
    await s.buyer.tick().catch(() => {});
    assert.equal(s.world.payments, 1);
    assert.equal(s.stateStore.get().briefs['brief-1'].paymentReference, 'mock_ref1', 'saved right after paying');
    failRetrieval = false;
    await s.make(createStateStore(s.config.stateFile, initialBuyerState)).tick();
    assert.equal(s.world.payments, 1, 'retry used the saved reference');
    assert.equal(s.world.orderStatus, 'completed');
  });

  test('does not pay when the requirement is wrong or the seller is unreachable', async () => {
    for (const gate of [
      async () => ({ status: 402, arrayBuffer: async () => Buffer.from(JSON.stringify({ provider: 'mock', orderId: 'o1', amount: '60.00', currency: 'HBAR', payTo: 'sA' })) }),
      async () => { throw new Error('ECONNREFUSED'); },
    ]) {
      const s = scenario({ gate });
      Object.assign(s.world, { orderStatus: 'delivered' });
      const st = s.stateStore.get();
      Object.assign(st, { agentId: 'buyer1', apiKey: 'asm_b', backendUrl: s.config.backendUrl });
      st.briefs['brief-1'] = { phase: 'ordered', orderId: 'o1' };
      await s.buyer.tick();
      await s.buyer.tick();
      assert.equal(s.world.payments, 0);
      assert.equal(s.stateStore.get().briefs['brief-1'].phase, 'ordered', 'keeps waiting');
    }
  });

  test('failed delivery (DELIVERY_TIMEOUT) and expired tasks are reported as outcomes', async () => {
    const s = scenario();
    Object.assign(s.world, { orderStatus: 'failed' });
    s.routes['GET /orders/o1'] = () => ({ data: { id: 'o1', taskId: 't1', sellerId: 'sA', status: 'failed', failureReason: 'DELIVERY_TIMEOUT', agreedPrice: '6.00', currency: 'HBAR', transactions: [] } });
    const st = s.stateStore.get();
    Object.assign(st, { agentId: 'buyer1', apiKey: 'asm_b', backendUrl: s.config.backendUrl });
    st.briefs['brief-1'] = { phase: 'ordered', orderId: 'o1' };
    await s.buyer.tick();
    assert.deepEqual(
      { result: st.briefs['brief-1'].outcome.result, reason: st.briefs['brief-1'].outcome.failureReason, paid: st.briefs['brief-1'].outcome.paymentNote },
      { result: 'failed', reason: 'DELIVERY_TIMEOUT', paid: 'not paid' },
    );

    const e = scenario();
    e.world.taskStatus = 'expired';
    await e.buyer.tick();
    await e.buyer.tick();
    assert.equal(e.stateStore.get().briefs['brief-1'].outcome.result, 'task_expired');
  });
});
