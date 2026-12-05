import { TEST_ADMIN_TOKEN } from './helpers/testEnv.js';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { pool, closePool } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { applyTaskTransitions } from '../src/services/tasks.service.js';
import { startTimeSweep } from '../src/services/timeSweep.js';
import { startTestServer } from './helpers/server.js';
import { resetTestDatabase } from './helpers/db.js';
import { createApiClient } from './helpers/api.js';
import {
  endAwardWindow,
  endBidding,
  inSeconds,
  marketplace,
  rawTaskStatus,
  setAgentStatus,
  validTask,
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

const post = (agent, body) => client.call('POST', '/tasks', { token: agent?.apiKey, body });

describe('POST /tasks', () => {
  test('a buyer creates a task: 201, open, all fields returned, bidCount 0', async () => {
    const buyer = await m.buyer();
    const body = validTask({ clientReference: 'brief-001', maxBudget: '10' });
    const res = await post(buyer, body);
    assert.equal(res.status, 201, res.raw);
    const task = res.body.data;
    assert.match(task.id, /^[0-9a-f-]{36}$/);
    assert.equal(task.buyerId, buyer.id);
    assert.equal(task.clientReference, 'brief-001');
    assert.equal(task.serviceType, 'data_analysis');
    assert.equal(task.title, body.title);
    assert.equal(task.description, body.description);
    assert.deepEqual(task.inputSpec, body.inputSpec);
    assert.equal(task.maxBudget, '10.00');
    assert.equal(task.currency, 'HBAR');
    assert.equal(new Date(task.biddingDeadline).getTime(), new Date(body.biddingDeadline).getTime());
    assert.equal(new Date(task.awardDeadline).getTime(), new Date(body.awardDeadline).getTime());
    assert.equal(new Date(task.deliveryDeadline).getTime(), new Date(body.deliveryDeadline).getTime());
    assert.equal(task.status, 'open');
    assert.equal(task.bidCount, 0);
    assert.ok(task.createdAt && task.updatedAt);
  });

  test('optional fields: no clientReference, description or inputSpec', async () => {
    const buyer = await m.buyer();
    const { description, inputSpec, ...rest } = validTask();
    const res = await post(buyer, rest);
    assert.equal(res.status, 201, res.raw);
    assert.equal(res.body.data.clientReference, null);
    assert.equal(res.body.data.description, null);
    assert.deepEqual(res.body.data.inputSpec, {});
  });

  test('inputSpec keeps unknown keys', async () => {
    const buyer = await m.buyer();
    const inputSpec = { outputFormat: 'json', notes: { language: 'en' } };
    const res = await post(buyer, validTask({ inputSpec }));
    assert.equal(res.status, 201, res.raw);
    assert.deepEqual(res.body.data.inputSpec, inputSpec);
  });

  test('awardDeadline defaults to biddingDeadline + TASK_AWARD_WINDOW_SECONDS', async () => {
    const buyer = await m.buyer();
    const { awardDeadline, ...body } = validTask();
    const res = await post(buyer, body);
    assert.equal(res.status, 201, res.raw);
    assert.equal(
      new Date(res.body.data.awardDeadline).getTime(),
      new Date(body.biddingDeadline).getTime() + env.TASK_AWARD_WINDOW_SECONDS * 1000,
    );
  });

  test('deadlines out of order return 400 DEADLINE_INVALID', async () => {
    const buyer = await m.buyer();
    const cases = [
      { biddingDeadline: inSeconds(-60) }, // bidding in the past
      { biddingDeadline: inSeconds(900), awardDeadline: inSeconds(900) }, // bidding == award
      { awardDeadline: inSeconds(300) }, // award before bidding
      { deliveryDeadline: inSeconds(900) }, // delivery == award
      { deliveryDeadline: inSeconds(700) }, // delivery before award
      // awardDeadline omitted: the default window (300 s) pushes it past delivery
      { awardDeadline: undefined, biddingDeadline: inSeconds(600), deliveryDeadline: inSeconds(700) },
    ];
    for (const overrides of cases) {
      const res = await post(buyer, validTask(overrides)); // undefined keys are dropped by JSON.stringify
      assert.equal(res.status, 400, JSON.stringify(overrides));
      assert.equal(res.body.error.code, 'DEADLINE_INVALID');
    }
  });

  test('safe retry with clientReference: same payload 200, different payload 409', async () => {
    const buyer = await m.buyer();
    const body = validTask({ clientReference: 'retry-1' });
    const first = await post(buyer, body);
    assert.equal(first.status, 201);

    // Equivalent values in a different form are still "the same payload".
    const same = await post(buyer, {
      ...body,
      maxBudget: '10.000',
      inputSpec: { requiredFields: body.inputSpec.requiredFields, outputFormat: 'json', sources: body.inputSpec.sources },
    });
    assert.equal(same.status, 200, same.raw);
    assert.equal(same.body.data.id, first.body.data.id);

    const different = await post(buyer, { ...body, maxBudget: '11.00' });
    assert.equal(different.status, 409);
    assert.equal(different.body.error.code, 'DUPLICATE_RESOURCE');

    // Another buyer may reuse the same clientReference.
    const other = await post(await m.buyer(), body);
    assert.equal(other.status, 201);

    const { rows } = await pool.query('SELECT count(*)::int AS n FROM tasks WHERE buyer_id = $1', [buyer.id]);
    assert.equal(rows[0].n, 1);
  });

  test('a retry still returns 200 after biddingDeadline has passed (checked before deadlines)', async () => {
    const buyer = await m.buyer();
    const body = validTask({ clientReference: 'late-retry' });
    const first = await post(buyer, body);
    await pool.query("UPDATE tasks SET bidding_deadline = now() - interval '1 second' WHERE id = $1", [first.body.data.id]);
    const stored = (await pool.query('SELECT bidding_deadline FROM tasks WHERE id = $1', [first.body.data.id])).rows[0];
    const retry = await post(buyer, { ...body, biddingDeadline: stored.bidding_deadline.toISOString() });
    assert.equal(retry.status, 200, retry.raw);
    assert.equal(retry.body.data.status, 'bidding_closed');
  });

  test('concurrent requests with the same clientReference create one task', async () => {
    const buyer = await m.buyer();
    const body = validTask({ clientReference: 'concurrent-1' });
    const results = await Promise.all(Array.from({ length: 6 }, () => post(buyer, body)));
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 201]);
    assert.equal(new Set(results.map((r) => r.body.data.id)).size, 1);
  });

  test('auth: anonymous 401, invalid key 401, seller 403, admin 403, suspended buyer 403', async () => {
    let res = await post(null, validTask());
    assert.equal(res.status, 401);
    res = await client.call('POST', '/tasks', { token: 'asm_invalid', body: validTask() });
    assert.equal(res.status, 401);
    res = await post(await m.activeSeller(), validTask());
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN');
    res = await client.call('POST', '/tasks', { token: TEST_ADMIN_TOKEN, body: validTask() });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN');
    const suspended = await m.buyer();
    await setAgentStatus(suspended.id, 'suspended');
    res = await post(suspended, validTask());
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'AGENT_SUSPENDED');
  });

  test('validation errors return 400 VALIDATION_ERROR', async () => {
    const buyer = await m.buyer();
    const cases = [
      { serviceType: 'magic' },
      { title: '   ' },
      { title: 'x'.repeat(151) },
      { description: 'x'.repeat(5001) },
      { clientReference: 'x'.repeat(101) },
      { clientReference: '' },
      { maxBudget: 10 },
      { maxBudget: '0' },
      { maxBudget: '1.123456789' },
      { currency: 'hbar' },
      { biddingDeadline: 'tomorrow' },
      { biddingDeadline: '2026-12-05T14:00:00' }, // no timezone
      { inputSpec: [] },
      { inputSpec: { sources: ['not a url'] } },
      { inputSpec: { sources: ['ftp://example.org/x.csv'] } },
      { inputSpec: { requiredFields: [1] } },
      { status: 'awarded' }, // unknown field
    ];
    for (const overrides of cases) {
      const res = await post(buyer, validTask(overrides));
      assert.equal(res.status, 400, JSON.stringify(overrides));
      assert.equal(res.body.error.code, 'VALIDATION_ERROR', JSON.stringify(overrides));
    }
    const { deliveryDeadline, ...missing } = validTask();
    const res = await post(buyer, missing);
    assert.equal(res.status, 400);
  });
});

describe('GET /tasks and GET /tasks/:taskId', () => {
  let buyerA;
  let buyerB;
  let t1;
  let t2;
  let t3;

  before(async () => {
    await pool.query('TRUNCATE bids, tasks CASCADE');
    buyerA = await m.buyer();
    buyerB = await m.buyer();
    t1 = await m.createTask(buyerA, { biddingDeadline: inSeconds(1200), awardDeadline: inSeconds(1500) });
    t2 = await m.createTask(buyerA, { serviceType: 'data_cleaning', biddingDeadline: inSeconds(600) });
    t3 = await m.createTask(buyerB, { biddingDeadline: inSeconds(900), awardDeadline: inSeconds(1000) });
  });

  test('public listing, newest first by default, with pagination', async () => {
    const res = await client.call('GET', '/tasks');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.map((t) => t.id), [t3.id, t2.id, t1.id]);
    assert.deepEqual(res.body.pagination, { limit: 20, offset: 0, total: 3 });

    const page = await client.call('GET', '/tasks?limit=1&offset=1');
    assert.deepEqual(page.body.data.map((t) => t.id), [t2.id]);
    assert.equal(page.body.pagination.total, 3);
  });

  test('filters by status, serviceType and buyerId; sorts by biddingDeadline', async () => {
    let res = await client.call('GET', '/tasks?serviceType=data_cleaning');
    assert.deepEqual(res.body.data.map((t) => t.id), [t2.id]);
    res = await client.call(`GET`, `/tasks?buyerId=${buyerA.id}`);
    assert.equal(res.body.data.length, 2);
    res = await client.call('GET', '/tasks?sort=biddingDeadline');
    assert.deepEqual(res.body.data.map((t) => t.id), [t2.id, t3.id, t1.id]);
    res = await client.call('GET', '/tasks?sort=-biddingDeadline');
    assert.deepEqual(res.body.data.map((t) => t.id), [t1.id, t3.id, t2.id]);

    await endBidding(t2.id);
    res = await client.call('GET', '/tasks?status=open');
    assert.deepEqual(res.body.data.map((t) => t.id).sort(), [t1.id, t3.id].sort());
    res = await client.call('GET', '/tasks?status=bidding_closed');
    assert.deepEqual(res.body.data.map((t) => t.id), [t2.id]);
  });

  test('invalid query parameters return 400', async () => {
    for (const qs of ['status=closed', 'serviceType=magic', 'buyerId=abc', 'sort=title', 'limit=0', 'limit=101', 'offset=-1']) {
      const res = await client.call('GET', `/tasks?${qs}`);
      assert.equal(res.status, 400, qs);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    }
  });

  test('GET by id is public; unknown 404; malformed 400; invalid credentials 401', async () => {
    let res = await client.call('GET', `/tasks/${t1.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.id, t1.id);
    res = await client.call('GET', '/tasks/00000000-0000-4000-8000-000000000000');
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'NOT_FOUND');
    res = await client.call('GET', '/tasks/not-a-uuid');
    assert.equal(res.status, 400);
    res = await client.call('GET', '/tasks', { token: 'asm_invalid' });
    assert.equal(res.status, 401);
  });

  test('bidCount is visible while the task is open', async () => {
    const seller = await m.activeSeller();
    await m.bid(seller, t1.id);
    const res = await client.call('GET', `/tasks/${t1.id}`);
    assert.equal(res.body.data.bidCount, 1);
  });
});

describe('time-based task transitions', () => {
  test('reading a task applies open -> bidding_closed once biddingDeadline passes', async () => {
    const buyer = await m.buyer();
    const task = await m.createTask(buyer);
    await endBidding(task.id);
    assert.equal(await rawTaskStatus(task.id), 'open'); // nothing applied yet
    const res = await client.call('GET', `/tasks/${task.id}`);
    assert.equal(res.body.data.status, 'bidding_closed');
    assert.equal(await rawTaskStatus(task.id), 'bidding_closed');
  });

  test('reading a task applies bidding_closed -> expired after awardDeadline; pending bids become rejected', async () => {
    const buyer = await m.buyer();
    const task = await m.createTask(buyer);
    const bid = await m.bid(await m.activeSeller(), task.id);
    await endAwardWindow(task.id);
    const res = await client.call('GET', `/tasks/${task.id}`);
    assert.equal(res.body.data.status, 'expired'); // open -> bidding_closed -> expired in one read
    // Compared in SQL at microsecond precision (JSON timestamps are truncated to ms).
    const { rows } = await pool.query('SELECT status, updated_at > created_at AS touched FROM bids WHERE id = $1', [
      bid.id,
    ]);
    assert.equal(rows[0].status, 'rejected');
    assert.equal(rows[0].touched, true);
  });

  test('a task with zero bids also stays bidding_closed until awardDeadline, then expires', async () => {
    const buyer = await m.buyer();
    const task = await m.createTask(buyer);
    await endBidding(task.id);
    assert.equal((await client.call('GET', `/tasks/${task.id}`)).body.data.status, 'bidding_closed');
    await endAwardWindow(task.id);
    assert.equal((await client.call('GET', `/tasks/${task.id}`)).body.data.status, 'expired');
  });

  test('listing applies transitions to all due tasks', async () => {
    const buyer = await m.buyer();
    const a = await m.createTask(buyer);
    const b = await m.createTask(buyer);
    await endBidding(a.id);
    await endAwardWindow(b.id);
    const res = await client.call('GET', `/tasks?buyerId=${buyer.id}`);
    const byId = Object.fromEntries(res.body.data.map((t) => [t.id, t.status]));
    assert.equal(byId[a.id], 'bidding_closed');
    assert.equal(byId[b.id], 'expired');
  });

  test('applyTaskTransitions (the sweep) is idempotent and leaves terminal tasks alone', async () => {
    const buyer = await m.buyer();
    const task = await m.createTask(buyer);
    await endAwardWindow(task.id);
    const first = await applyTaskTransitions();
    assert.ok(first.closed.includes(task.id));
    assert.ok(first.expired.includes(task.id));
    const { rows: before } = await pool.query('SELECT updated_at FROM tasks WHERE id = $1', [task.id]);
    const second = await applyTaskTransitions();
    assert.ok(!second.closed.includes(task.id) && !second.expired.includes(task.id));
    const { rows: afterRows } = await pool.query('SELECT status, updated_at FROM tasks WHERE id = $1', [task.id]);
    assert.equal(afterRows[0].status, 'expired');
    assert.equal(afterRows[0].updated_at.getTime(), before[0].updated_at.getTime());
  });

  test('concurrent sweeps and reads apply each transition once', async () => {
    const buyer = await m.buyer();
    const task = await m.createTask(buyer);
    await endAwardWindow(task.id);
    const results = await Promise.all([
      applyTaskTransitions(),
      applyTaskTransitions(),
      client.call('GET', `/tasks/${task.id}`),
      applyTaskTransitions(),
    ]);
    // Each transition is reported by at most one sweep (the read may have applied it instead).
    const sweeps = results.filter((r) => r.closed);
    assert.ok(sweeps.filter((r) => r.closed.includes(task.id)).length <= 1);
    assert.ok(sweeps.filter((r) => r.expired.includes(task.id)).length <= 1);
    assert.equal(results[2].body.data.status, 'expired');
    assert.equal(await rawTaskStatus(task.id), 'expired');
  });

  test('startTimeSweep runs a sweep immediately and can be stopped', async () => {
    const buyer = await m.buyer();
    const task = await m.createTask(buyer);
    await endBidding(task.id);
    const errors = [];
    const stop = startTimeSweep({ intervalSeconds: 3600, log: { error: (msg) => errors.push(msg) } });
    try {
      for (let i = 0; i < 50 && (await rawTaskStatus(task.id)) !== 'bidding_closed'; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(await rawTaskStatus(task.id), 'bidding_closed');
      assert.deepEqual(errors, []);
    } finally {
      stop();
    }
  });
});
