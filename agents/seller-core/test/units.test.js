import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeStats, DatasetError, parseDataset } from '../src/analysis.js';
import { isLoopbackUrl, loadSellerConfig, loopbackBindHost } from '../src/config.js';
import { createGateServer } from '../src/gate.js';
import { createDeliverableStore, sha256 } from '../src/deliverables.js';
import { createLogger } from '../src/lib/log.js';
import { fromUnits, multiplyByRatio, toUnits } from '../src/lib/money.js';
import { createStateStore } from '../src/lib/state.js';
import { buildDeliverable } from '../src/report.js';
import { evaluateTask, priceFor } from '../src/strategy.js';

// Temporary directories created by these tests; removed when the file finishes.
const tmpDirs = [];
const tmp = (prefix) => { const d = mkdtempSync(join(tmpdir(), prefix)); tmpDirs.push(d); return d; };
process.on('exit', () => tmpDirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const ENV = {
  BACKEND_URL: 'http://localhost:3000/',
  AGENT_NAME: 'Seller T',
  PORT: '4001',
  PUBLIC_URL: 'http://localhost:4001',
  MIN_PRICE: '5.00',
  PRICE_FACTOR: '0.60',
  BASE_DELIVERY_SECONDS: '60',
};
const CSV = 'region,value\nnorth,10\nnorth,20\nnorth,30\nsouth,1\nsouth,2\nsouth,4\nsouth,5';

describe('config', () => {
  test('valid configuration with defaults', () => {
    const c = loadSellerConfig(ENV, '/srv/a');
    assert.equal(c.backendUrl, 'http://localhost:3000');
    assert.equal(c.paymentProvider, 'mock');
    assert.deepEqual(c.serviceTypes, ['data_analysis']);
    assert.equal(c.currency, 'HBAR');
    assert.equal(c.stateFile, '/srv/a/state.json');
    assert.equal(c.deliverablesDir, '/srv/a/deliverables');
    assert.equal(c.llm.provider, 'none');
    assert.equal(c.capabilityTestFailFirst, false);
  });

  test('lists every problem; never echoes values', () => {
    assert.throws(
      () => loadSellerConfig({ BACKEND_URL: 'ftp://x', PRICE_FACTOR: '1.5', MIN_PRICE: 'abc', PORT: '99999', SIMULATE_NO_DELIVERY: 'maybe' }),
      (err) => {
        for (const name of ['BACKEND_URL', 'AGENT_NAME', 'PUBLIC_URL', 'PRICE_FACTOR', 'MIN_PRICE', 'PORT', 'BASE_DELIVERY_SECONDS', 'SIMULATE_NO_DELIVERY']) {
          assert.ok(err.problems.some((p) => p.startsWith(name)), name);
        }
        assert.ok(!err.message.includes('abc'));
        return true;
      },
    );
  });

  test('payment gate host: the exact loopback address of a loopback PUBLIC_URL, all interfaces otherwise, GATE_HOST overrides', () => {
    for (const [url, host] of [
      ['http://localhost:4001', '127.0.0.1'],
      ['http://LOCALHOST:4001', '127.0.0.1'],
      ['http://127.0.0.1:4001', '127.0.0.1'],
      ['http://127.0.0.2:4001', '127.0.0.2'],
      ['http://127.1:4001', '127.0.0.1'], // URL parsing normalises short IPv4 forms
      ['http://[::1]:4001', '::1'],
      ['http://[0:0:0:0:0:0:0:1]:4001', '::1'],
    ]) {
      assert.equal(loopbackBindHost(url), host, url);
      assert.equal(isLoopbackUrl(url), true, url);
      assert.equal(loadSellerConfig({ ...ENV, PUBLIC_URL: url }).gateHost, host, url);
    }
    assert.equal(loadSellerConfig(ENV).gateHost, '127.0.0.1', 'default ENV uses http://localhost:4001');
    for (const url of ['https://seller.example.com', 'http://192.168.1.20:4001', 'http://127.example.com', 'http://[::2]:4001', 'http://0.0.0.0:4001']) {
      assert.equal(loopbackBindHost(url), undefined, url);
      assert.equal(isLoopbackUrl(url), false, url);
      assert.equal(loadSellerConfig({ ...ENV, PUBLIC_URL: url }).gateHost, undefined, url);
    }
    assert.equal(loadSellerConfig({ ...ENV, GATE_HOST: '0.0.0.0' }).gateHost, '0.0.0.0');
    assert.equal(loadSellerConfig({ ...ENV, PUBLIC_URL: 'http://[::1]:4001', GATE_HOST: '127.0.0.1' }).gateHost, '127.0.0.1');
    assert.equal(loadSellerConfig({ ...ENV, PUBLIC_URL: 'https://seller.example.com', GATE_HOST: '::' }).gateHost, '::');
    assert.throws(() => loadSellerConfig({ ...ENV, GATE_HOST: 'bad host/x' }), /GATE_HOST must be a host name or IP address/);
  });

  // Binds a real gate to the configured host and checks that the buyer's URL reaches it.
  async function withGate(publicUrlFor, check) {
    const server = createGateServer({ client: {}, store: {}, getAgentId: () => 'seller-1', log: createLogger('T', { sink: { log() {}, error() {} } }) });
    const config = loadSellerConfig({ ...ENV, PUBLIC_URL: publicUrlFor(4001) });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port: 0, host: config.gateHost }, resolve);
    });
    try {
      await check(server.address());
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
  const health = async (url) => {
    const res = await fetch(`${url}/health`);
    assert.equal(res.status, 200, url);
    assert.deepEqual(await res.json(), { status: 'ok', agentId: 'seller-1' });
  };

  test('IPv4: a localhost PUBLIC_URL binds 127.0.0.1 and is reachable through http://localhost and http://127.0.0.1', async () => {
    await withGate((p) => `http://localhost:${p}`, async ({ address, port }) => {
      assert.equal(address, '127.0.0.1');
      await health(`http://localhost:${port}`);
      await health(`http://127.0.0.1:${port}`);
    });
    await withGate((p) => `http://127.0.0.1:${p}`, async ({ address, port }) => {
      assert.equal(address, '127.0.0.1');
      await health(`http://127.0.0.1:${port}`);
    });
  });

  test('IPv6: a [::1] PUBLIC_URL binds ::1 (not 127.0.0.1) and is reachable through http://[::1]', async () => {
    await withGate((p) => `http://[::1]:${p}`, async ({ address, family, port }) => {
      assert.equal(address, '::1');
      assert.equal(family, 'IPv6');
      await health(`http://[::1]:${port}`);
      await assert.rejects(fetch(`http://127.0.0.1:${port}/health`), 'not listening on IPv4');
    });
  });

  test('x402, an LLM provider (D15 open) and unsupported service types are refused', () => {
    for (const [key, value, expected] of [
      ['PAYMENT_PROVIDER', 'x402', /pending validation/],
      ['LLM_PROVIDER', 'anthropic', /D15/],
      ['SERVICE_TYPES', 'data_analysis,data_collection', /cannot execute/],
    ]) {
      assert.throws(() => loadSellerConfig({ ...ENV, [key]: value }), expected);
    }
  });
});

describe('analysis', () => {
  test('per-region statistics, odd and even medians', () => {
    assert.deepEqual(computeStats(parseDataset(CSV)), {
      north: { count: 3, mean: 20, median: 20, min: 10, max: 30 },
      south: { count: 4, mean: 3, median: 3, min: 1, max: 5 },
    });
  });

  test('rounds means to 2 decimals', () => {
    assert.equal(computeStats(parseDataset('region,value\na,1\na,1\na,2')).a.mean, 1.33);
  });

  test('malformed datasets are refused', () => {
    for (const csv of ['', 'x,y\na,1', 'region,value', 'region,value\na,abc', 'region,value\n,1', 'region,value\na,1,2', undefined]) {
      assert.throws(() => parseDataset(csv), DatasetError, String(csv));
    }
  });
});

describe('money and pricing', () => {
  test('BigInt money helpers', () => {
    assert.equal(fromUnits(toUnits('10')), '10.00');
    assert.equal(fromUnits(toUnits('0.12345678')), '0.12345678');
    assert.equal(fromUnits(multiplyByRatio(toUnits('10.00'), '0.6')), '6.00');
  });

  test('price = max(MIN_PRICE, budget × factor), capped at budget, in cents', () => {
    const cfg = { minPrice: '5.00', priceFactor: '0.60' };
    assert.equal(priceFor('10.00', cfg), '6.00');
    assert.equal(priceFor('7.00', cfg), '5.00'); // 4.20 < min
    assert.equal(priceFor('4.99', cfg), null); // budget below min
    assert.equal(priceFor('5.009', cfg), '5.00');
    assert.equal(priceFor('10.00', { minPrice: '1.00', priceFactor: '1' }), '10.00');
    assert.equal(priceFor('3.33', { minPrice: '0.01', priceFactor: '0.333' }), '1.11');
  });
});

describe('bid decision', () => {
  const config = loadSellerConfig(ENV);
  const NOW = Date.parse('2026-12-05T12:00:00Z');
  const task = (over = {}) => ({
    status: 'open', serviceType: 'data_analysis', currency: 'HBAR', maxBudget: '10.00',
    biddingDeadline: '2026-12-05T12:00:30Z', deliveryDeadline: '2026-12-05T13:00:00Z',
    inputSpec: { dataset: CSV, outputFormat: 'json', requiredFields: ['region', 'mean', 'summary'] },
    ...over,
  });

  test('bids on a matching task', () => {
    assert.deepEqual(evaluateTask(task(), config, NOW), { bid: true, price: '6.00', estDeliverySeconds: 60 });
  });

  test('skips tasks that fail a rule', () => {
    const cases = [
      [{ serviceType: 'data_cleaning' }, /not offered/],
      [{ currency: 'USDC' }, /currency/],
      [{ maxBudget: '4.00' }, /below minimum/],
      [{ biddingDeadline: '2026-12-05T12:00:00.500Z' }, /too soon/],
      [{ deliveryDeadline: '2026-12-05T12:01:00Z' }, /not feasible/],
      [{ inputSpec: { dataset: CSV, outputFormat: 'csv' } }, /output format/],
      [{ inputSpec: { dataset: CSV, requiredFields: ['region', 'stddev'] } }, /stddev/],
      [{ inputSpec: {} }, /dataset unusable/],
      [{ status: 'bidding_closed' }, /bidding_closed/],
    ];
    for (const [over, reason] of cases) {
      const d = evaluateTask(task(over), config, NOW);
      assert.equal(d.bid, false, JSON.stringify(over));
      assert.match(d.reason, reason);
    }
  });
});

describe('deliverables', () => {
  test('built in code, stored once, hash stable', () => {
    const dir = tmp('asm-deliv-');
    const store = createDeliverableStore(dir);
    const orderId = '11111111-2222-4333-8444-555555555555';
    const order = { id: orderId };
    const t = { id: 'task-1', serviceType: 'data_analysis', inputSpec: { dataset: CSV } };
    let builds = 0;
    const build = () => {
      builds += 1;
      return buildDeliverable({ order, task: t, sellerId: 's1' });
    };
    const first = store.getOrCreate(orderId, build);
    const second = store.getOrCreate(orderId, build);
    assert.equal(builds, 1);
    assert.equal(sha256(first), sha256(second));
    const parsed = JSON.parse(first);
    assert.equal(parsed.orderId, orderId);
    assert.equal(parsed.narrativeSource, 'template');
    assert.deepEqual(parsed.results.map((r) => [r.region, r.mean, r.median]), [['north', 20, 20], ['south', 3, 3]]);
    assert.ok(parsed.results.every((r) => typeof r.summary === 'string' && r.summary.length > 0));
    assert.throws(() => store.getOrCreate('../etc/passwd', build), /invalid order id/);
    assert.equal(store.has('../etc/passwd'), false);
  });
});

describe('state and logging', () => {
  test('state file is written atomically with mode 600', () => {
    const file = join(tmp('asm-state-'), 'nested', 'state.json');
    const store = createStateStore(file, () => ({ agentId: null, tasks: {} }));
    store.load().agentId = 'a1';
    store.save();
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { agentId: 'a1', tasks: {} });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(store.reset({ agentId: 'a2' }), { agentId: 'a2', tasks: {} });
  });

  test('logger redacts credential fields', () => {
    const lines = [];
    const log = createLogger('t', { sink: { log: (l) => lines.push(l), error: (l) => lines.push(l) } });
    log.info('hello', { apiKey: 'asm_secret', nested: { authorization: 'Bearer x' }, ok: 1 });
    assert.ok(!lines[0].includes('asm_secret') && !lines[0].includes('Bearer x'));
    assert.match(lines[0], /"ok":1/);
  });
});
