import { TEST_ADMIN_TOKEN } from './helpers/testEnv.js';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { pool, closePool } from '../src/config/db.js';
import {
  generateCapabilityTest,
  computeExpected,
  RESULT_FIELDS,
  GENERATOR_VERSION,
} from '../src/services/capabilityTestGenerator.js';
import { gradeSubmission } from '../src/services/capabilityTestGrader.js';
import { startTestServer } from './helpers/server.js';
import { resetTestDatabase } from './helpers/db.js';
import { createApiClient } from './helpers/api.js';

// --- an independent "seller" solution: parse the CSV and compute with floats ---

function parseCsv(content) {
  const [header, ...lines] = content.trim().split('\n');
  assert.equal(header, 'region,value');
  return lines.map((line) => {
    const [region, value] = line.split(',');
    return { region, value: Number(value) };
  });
}

// Unrounded statistics computed with floats.
function solveRaw(content) {
  const groups = {};
  for (const { region, value } of parseCsv(content)) (groups[region] ??= []).push(value);
  const result = {};
  for (const [region, values] of Object.entries(groups)) {
    values.sort((a, b) => a - b);
    const n = values.length;
    const mean = values.reduce((sum, v) => sum + v, 0) / n;
    const median = n % 2 === 1 ? values[(n - 1) / 2] : (values[n / 2 - 1] + values[n / 2]) / 2;
    result[region] = { count: n, mean, median, min: values[0], max: values[n - 1] };
  }
  return result;
}

// What a typical seller submits: float mean rounded with toFixed(2). At exact
// ties (x.xx5) this can differ from the backend's half-up rounding by 0.01,
// which the ±0.01 tolerance accepts.
function solve(content) {
  const raw = solveRaw(content);
  for (const stats of Object.values(raw)) stats.mean = Number(stats.mean.toFixed(2));
  return raw;
}

// Secret fields that must never appear in an API response.
const SECRET_FIELDS = /"expected"|expected_result|expectedResult|"seed"|generatorVersion|submitted_result|submittedResult/;

// Every decimal shifted by +1, so only the counts stay correct (score 0.2).
function wrongAnswer(correct) {
  return Object.fromEntries(
    Object.entries(correct).map(([region, s]) => [
      region,
      { count: s.count, mean: s.mean + 1, median: s.median + 1, min: s.min + 1, max: s.max + 1 },
    ]),
  );
}

const OPTIONS = { tolerance: 0.01, passThreshold: 0.8 };

// ---------------------------------------------------------------------------
// Generator (pure)
// ---------------------------------------------------------------------------

describe('capability test generator', () => {
  test('is deterministic: the same seed reproduces the same test', () => {
    assert.deepEqual(generateCapabilityTest(12345), generateCapabilityTest(12345));
    assert.equal(generateCapabilityTest(12345).generatorVersion, GENERATOR_VERSION);
  });

  test('different seeds produce different datasets', () => {
    const contents = new Set([1, 2, 3, 4, 5, 6, 7, 8].map((seed) => generateCapabilityTest(seed).dataset.content));
    assert.equal(contents.size, 8);
  });

  test('datasets have 50 rows, 3–5 regions each with data, and one-decimal values in [1.0, 99.9]', () => {
    for (let seed = 0; seed < 200; seed += 1) {
      const { dataset, expected } = generateCapabilityTest(seed * 7919);
      assert.equal(dataset.format, 'csv');
      const rows = parseCsv(dataset.content);
      assert.equal(rows.length, 50);

      const regions = new Set(rows.map((r) => r.region));
      assert.ok(regions.size >= 3 && regions.size <= 5, `seed ${seed}: ${regions.size} regions`);
      assert.deepEqual(Object.keys(expected).sort(), [...regions].sort());

      for (const { value } of rows) {
        assert.ok(value >= 1 && value <= 99.9);
        assert.ok(Number.isInteger(Math.round(value * 10)) && Math.abs(value * 10 - Math.round(value * 10)) < 1e-9);
      }
    }
  });

  test('the expected answer matches an independent float computation for 200 seeds', () => {
    for (let seed = 0; seed < 200; seed += 1) {
      const { dataset, expected } = generateCapabilityTest(seed * 104729 + 1);
      const solved = solveRaw(dataset.content);

      for (const [region, stats] of Object.entries(expected)) {
        assert.deepEqual(Object.keys(stats), RESULT_FIELDS);
        assert.equal(stats.count, solved[region].count);
        for (const field of ['mean', 'median', 'min', 'max']) {
          assert.match(stats[field], /^\d+\.\d{2}$/, 'two-decimal string');
          assert.ok(
            Math.abs(Number(stats[field]) - solved[region][field]) <= 0.005 + 1e-9,
            `seed ${seed} ${region}.${field}: ${stats[field]} vs ${solved[region][field]}`,
          );
        }
      }
    }
  });

  test('computeExpected handles odd/even medians and rounds the mean half-up', () => {
    const rows = [
      { region: 'a', tenths: 10 }, { region: 'a', tenths: 20 }, // even: median 1.50
      { region: 'b', tenths: 10 }, { region: 'b', tenths: 11 }, { region: 'b', tenths: 11 }, // mean 1.0666 → 1.07
    ];
    assert.deepEqual(computeExpected(rows), {
      a: { count: 2, mean: '1.50', median: '1.50', min: '1.00', max: '2.00' },
      b: { count: 3, mean: '1.07', median: '1.10', min: '1.00', max: '1.10' },
    });
  });
});

// ---------------------------------------------------------------------------
// Grader (pure)
// ---------------------------------------------------------------------------

describe('capability test grader', () => {
  const expected = {
    north: { count: 3, mean: '12.40', median: '11.00', min: '3.10', max: '30.00' },
    south: { count: 2, mean: '5.55', median: '5.55', min: '5.10', max: '6.00' },
  };
  const perfect = {
    north: { count: 3, mean: 12.4, median: 11, min: 3.1, max: 30 },
    south: { count: 2, mean: '5.55', median: '5.55', min: '5.10', max: '6.00' },
  };

  test('a perfect answer scores 1 and passes (numbers and numeric strings both accepted)', () => {
    assert.deepEqual(gradeSubmission(expected, perfect, OPTIONS), { correct: 10, total: 10, score: 1, passed: true });
  });

  test('decimals within ±0.01 are correct; beyond it they are wrong', () => {
    const within = structuredClone(perfect);
    within.north.mean = 12.41; // exactly at the boundary
    within.north.median = 10.99;
    assert.equal(gradeSubmission(expected, within, OPTIONS).correct, 10);

    const beyond = structuredClone(perfect);
    beyond.north.mean = 12.42;
    assert.equal(gradeSubmission(expected, beyond, OPTIONS).correct, 9);
  });

  test('counts must match exactly', () => {
    const answer = structuredClone(perfect);
    answer.north.count = 4;
    assert.equal(gradeSubmission(expected, answer, OPTIONS).correct, 9);
  });

  test('missing regions count as wrong; extra regions are ignored', () => {
    const missing = { north: perfect.north };
    assert.deepEqual(gradeSubmission(expected, missing, OPTIONS), { correct: 5, total: 10, score: 0.5, passed: false });

    const extra = { ...perfect, east: { count: 1, mean: 1, median: 1, min: 1, max: 1 } };
    assert.deepEqual(gradeSubmission(expected, extra, OPTIONS), { correct: 10, total: 10, score: 1, passed: true });
  });

  test('a score exactly at the 0.8 threshold passes; just below fails', () => {
    const eightOfTen = structuredClone(perfect);
    eightOfTen.north.max = 99;
    eightOfTen.south.max = 99;
    assert.deepEqual(gradeSubmission(expected, eightOfTen, OPTIONS), { correct: 8, total: 10, score: 0.8, passed: true });

    const sevenOfTen = structuredClone(eightOfTen);
    sevenOfTen.south.min = 99;
    assert.deepEqual(gradeSubmission(expected, sevenOfTen, OPTIONS), { correct: 7, total: 10, score: 0.7, passed: false });
  });

  test('scores are floored to 3 decimals and the pass decision uses the exact fraction', () => {
    const threeRegions = { ...expected, east: { count: 1, mean: '1.00', median: '1.00', min: '1.00', max: '1.00' } };
    const answer = { ...structuredClone(perfect), east: { count: 1, mean: 1, median: 1, min: 1, max: 5 } };
    answer.north.max = 0; // 13 of 15 correct = 0.8666…
    assert.deepEqual(gradeSubmission(threeRegions, answer, OPTIONS), { correct: 13, total: 15, score: 0.866, passed: true });
  });
});

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

describe('capability test API', () => {
  let server;
  let client;

  before(async () => {
    await resetTestDatabase();
    server = await startTestServer(createApp());
    client = createApiClient(server.baseUrl);
  });

  after(async () => {
    await server.close();
    await closePool();
  });

  const issue = (seller, { agentId = seller.id, serviceType = 'data_analysis', token = seller.apiKey } = {}) =>
    client.call('POST', `/agents/${agentId}/capability-tests`, { token, body: { serviceType } });

  const submit = (seller, testId, result, { agentId = seller.id, token = seller.apiKey } = {}) =>
    client.call('POST', `/agents/${agentId}/capability-tests/${testId}/submissions`, { token, body: { result } });

  const testRow = async (id) => (await pool.query('SELECT * FROM capability_tests WHERE id = $1', [id])).rows[0];
  const agentStatus = async (id) => (await pool.query('SELECT status FROM agents WHERE id = $1', [id])).rows[0].status;

  describe('issuing a test', () => {
    test('a pending_test seller receives a randomised test without the answer key', async () => {
      const seller = await client.registerAgent('seller');
      const res = await issue(seller);

      assert.equal(res.status, 201);
      const t = res.body.data;
      assert.equal(t.agentId, seller.id);
      assert.equal(t.serviceType, 'data_analysis');
      assert.equal(t.status, 'issued');
      assert.equal(t.tolerance, '0.01');
      assert.equal(t.passThreshold, '0.8');
      assert.equal(t.score, null);
      assert.equal(t.passed, null);
      assert.equal(t.gradedAt, null);
      assert.equal(t.dataset.format, 'csv');
      assert.equal(parseCsv(t.dataset.content).length, 50);
      assert.ok(t.instructions.includes('median'));
      assert.equal(t.expectedOutputSchema.type, 'object');

      assert.doesNotMatch(res.raw, SECRET_FIELDS, 'no answer key, seed or submission in the response');
    });

    test('the stored seed reproduces the stored answer key (reproducible generation)', async () => {
      const seller = await client.registerAgent('seller');
      const { body } = await issue(seller);
      const row = await testRow(body.data.id);

      assert.deepEqual(generateCapabilityTest(Number(row.challenge.seed)).expected, row.expected_result);
      assert.equal(row.challenge.dataset.content, body.data.dataset.content);
    });

    test('asking again returns the same open test (200), even after a long time', async () => {
      const seller = await client.registerAgent('seller');
      const first = await issue(seller);
      const second = await issue(seller);
      assert.equal(second.status, 200);
      assert.equal(second.body.data.id, first.body.data.id);

      await pool.query("UPDATE capability_tests SET issued_at = now() - interval '3 hours' WHERE id = $1", [first.body.data.id]);
      const later = await issue(seller);
      assert.equal(later.status, 200);
      assert.equal(later.body.data.id, first.body.data.id, 'abandoned tests stay open (no expiry in the MVP)');
    });

    test('concurrent requests create only one open test', async () => {
      const seller = await client.registerAgent('seller');
      const results = await Promise.all([issue(seller), issue(seller), issue(seller)]);
      const ids = new Set(results.map((r) => r.body.data.id));

      assert.equal(ids.size, 1);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 201]);
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM capability_tests WHERE agent_id = $1', [seller.id]);
      assert.equal(rows[0].n, 1);
    });

    test('only data_analysis tests exist; unknown fields are rejected', async () => {
      const seller = await client.registerAgent('seller');
      for (const body of [{ serviceType: 'data_collection' }, { serviceType: 'web_scraping' }, {}, { serviceType: 'data_analysis', seed: 1 }]) {
        const res = await client.call('POST', `/agents/${seller.id}/capability-tests`, { token: seller.apiKey, body });
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      }
    });

    test('buyers, other agents, the admin token and anonymous callers cannot request tests', async () => {
      const seller = await client.registerAgent('seller');
      const buyer = await client.registerAgent('buyer');
      const other = await client.registerAgent('seller');

      const asBuyer = await issue(buyer);
      assert.equal(asBuyer.status, 403);
      assert.equal(asBuyer.body.error.code, 'FORBIDDEN');

      const forSomeoneElse = await issue(other, { agentId: seller.id });
      assert.equal(forSomeoneElse.status, 403);

      const asAdmin = await issue(seller, { token: TEST_ADMIN_TOKEN });
      assert.equal(asAdmin.status, 403);

      const anonymous = await client.call('POST', `/agents/${seller.id}/capability-tests`, { body: { serviceType: 'data_analysis' } });
      assert.equal(anonymous.status, 401);
    });

    test('a suspended seller cannot request a test', async () => {
      const seller = await client.registerAgent('seller');
      await pool.query("UPDATE agents SET status = 'suspended' WHERE id = $1", [seller.id]);
      const res = await issue(seller);

      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, 'AGENT_SUSPENDED');
    });
  });

  describe('submitting and grading', () => {
    test('a correct answer passes and activates the seller', async () => {
      const seller = await client.registerAgent('seller');
      const { body } = await issue(seller);
      const res = await submit(seller, body.data.id, solve(body.data.dataset.content));

      assert.equal(res.status, 200);
      assert.equal(res.body.data.agentStatus, 'active');
      assert.equal(res.body.data.test.status, 'graded');
      assert.equal(res.body.data.test.passed, true);
      assert.equal(res.body.data.test.score, '1');
      assert.ok(res.body.data.test.gradedAt);
      assert.doesNotMatch(res.raw, SECRET_FIELDS, 'graded responses do not reveal the answer key');

      assert.equal(await agentStatus(seller.id), 'active');
      const profile = await client.call('GET', `/agents/${seller.id}`);
      assert.equal(profile.body.data.status, 'active');
      assert.equal(profile.body.data.reputation.capabilityTestScore, '1');
    });

    test('an incorrect answer fails; the seller stays pending_test and the attempt is recorded', async () => {
      const seller = await client.registerAgent('seller');
      const { body } = await issue(seller);
      const answer = wrongAnswer(solve(body.data.dataset.content));
      const res = await submit(seller, body.data.id, answer);

      assert.equal(res.status, 200);
      assert.equal(res.body.data.agentStatus, 'pending_test');
      assert.equal(res.body.data.test.passed, false);
      assert.equal(res.body.data.test.score, '0.2', 'only the counts are correct');

      const row = await testRow(body.data.id);
      assert.equal(row.status, 'graded');
      assert.deepEqual(row.submitted_result, answer);
      assert.equal(await agentStatus(seller.id), 'pending_test');

      const profile = await client.call('GET', `/agents/${seller.id}`);
      assert.equal(profile.body.data.reputation.capabilityTestScore, null, 'only passed tests count');
    });

    test('a score of exactly 0.8 passes', async () => {
      const seller = await client.registerAgent('seller');
      const { body } = await issue(seller);
      const answer = solve(body.data.dataset.content);
      for (const stats of Object.values(answer)) stats.max += 5; // 4 of 5 values correct per region

      const res = await submit(seller, body.data.id, answer);
      assert.equal(res.body.data.test.score, '0.8');
      assert.equal(res.body.data.test.passed, true);
      assert.equal(res.body.data.agentStatus, 'active');
    });

    test('a test can be submitted only once (409), including concurrent submissions', async () => {
      const seller = await client.registerAgent('seller');
      const { body } = await issue(seller);
      const answer = wrongAnswer(solve(body.data.dataset.content));

      const results = await Promise.all([submit(seller, body.data.id, answer), submit(seller, body.data.id, answer)]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      const conflict = results.find((r) => r.status === 409);
      assert.equal(conflict.body.error.code, 'CAPABILITY_TEST_ALREADY_GRADED');

      const again = await submit(seller, body.data.id, solve(body.data.dataset.content));
      assert.equal(again.status, 409, 'a later correct answer cannot overwrite the grade');
      assert.equal(await agentStatus(seller.id), 'pending_test');
    });

    test('structurally invalid submissions return 400 and leave the test open', async () => {
      const seller = await client.registerAgent('seller');
      const { body } = await issue(seller);
      const good = { count: 1, mean: 1, median: 1, min: 1, max: 1 };

      for (const result of [
        undefined,
        {},
        { north: { ...good, count: 1.5 } },
        { north: { ...good, mean: 'abc' } },
        { north: { count: 1, mean: 1, median: 1, min: 1 } },
        { north: { ...good, extra: 1 } },
        { north: [1, 2, 3] },
        Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`r${i}`, good])),
      ]) {
        const res = await client.call('POST', `/agents/${seller.id}/capability-tests/${body.data.id}/submissions`, {
          token: seller.apiKey,
          body: result === undefined ? {} : { result },
        });
        assert.equal(res.status, 400, JSON.stringify(result));
        assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      }

      assert.equal((await testRow(body.data.id)).status, 'issued');
      const valid = await submit(seller, body.data.id, solve(body.data.dataset.content));
      assert.equal(valid.status, 200);
    });

    test("sellers cannot submit to another seller's test", async () => {
      const owner = await client.registerAgent('seller');
      const intruder = await client.registerAgent('seller');
      const { body } = await issue(owner);
      const answer = solve(body.data.dataset.content);

      const viaOwnPath = await submit(intruder, body.data.id, answer);
      assert.equal(viaOwnPath.status, 404, "another seller's test is reported as not found");

      const viaOwnersPath = await submit(intruder, body.data.id, answer, { agentId: owner.id });
      assert.equal(viaOwnersPath.status, 403);

      assert.equal((await testRow(body.data.id)).status, 'issued');
      assert.equal(await agentStatus(owner.id), 'pending_test');
    });

    test('unknown or malformed test IDs are rejected', async () => {
      const seller = await client.registerAgent('seller');
      const unknown = await submit(seller, '3f1c2b9a-5d4e-4f6a-8b7c-9d0e1f2a3b4c', { a: { count: 1, mean: 1, median: 1, min: 1, max: 1 } });
      assert.equal(unknown.status, 404);

      const malformed = await submit(seller, 'not-a-uuid', { a: { count: 1, mean: 1, median: 1, min: 1, max: 1 } });
      assert.equal(malformed.status, 400);
    });
  });

  describe('retry limits and qualification', () => {
    test('a failed seller can retry, up to 3 tests per rolling hour (429 with retryAfterSeconds)', async () => {
      const seller = await client.registerAgent('seller');
      const ids = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { status, body } = await issue(seller);
        assert.equal(status, 201);
        ids.push(body.data.id);
        await submit(seller, body.data.id, wrongAnswer(solve(body.data.dataset.content)));
      }
      assert.equal(new Set(ids).size, 3, 'each retry gets a new dataset');

      const limited = await issue(seller);
      assert.equal(limited.status, 429);
      assert.equal(limited.body.error.code, 'RATE_LIMITED');
      const { retryAfterSeconds } = limited.body.error.details;
      assert.ok(Number.isInteger(retryAfterSeconds) && retryAfterSeconds > 0 && retryAfterSeconds <= 3600);

      // Once the oldest attempt leaves the rolling window, a new test can be issued.
      await pool.query("UPDATE capability_tests SET issued_at = now() - interval '61 minutes' WHERE id = $1", [ids[0]]);
      const afterWindow = await issue(seller);
      assert.equal(afterWindow.status, 201);

      const history = await pool.query(
        'SELECT score, passed FROM capability_tests WHERE agent_id = $1 AND status = $2', [seller.id, 'graded']);
      assert.equal(history.rows.length, 3, 'every graded attempt is kept');
    });

    test('an active seller cannot take another test or change its own status', async () => {
      const seller = await client.registerAgent('seller');
      const { body } = await issue(seller);
      await submit(seller, body.data.id, solve(body.data.dataset.content));

      const another = await issue(seller);
      assert.equal(another.status, 403);
      assert.equal(another.body.error.code, 'FORBIDDEN');

      const selfDemote = await client.call('PATCH', `/agents/${seller.id}`, { token: seller.apiKey, body: { status: 'pending_test' } });
      assert.equal(selfDemote.status, 400);
    });

    test('a pending_test seller cannot promote itself', async () => {
      const seller = await client.registerAgent('seller');
      const res = await client.call('PATCH', `/agents/${seller.id}`, { token: seller.apiKey, body: { status: 'active' } });
      assert.equal(res.status, 400);
      assert.equal(await agentStatus(seller.id), 'pending_test');
    });
  });
});
