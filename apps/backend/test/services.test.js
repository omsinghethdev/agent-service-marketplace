import { TEST_ADMIN_TOKEN } from './helpers/testEnv.js';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { pool, closePool } from '../src/config/db.js';
import { formatMoney, canonicalMoney } from '../src/utils/money.js';
import { startTestServer } from './helpers/server.js';
import { resetTestDatabase } from './helpers/db.js';
import { createApiClient } from './helpers/api.js';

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

// --- fixtures ----------------------------------------------------------------

const setStatus = (agentId, status) => pool.query('UPDATE agents SET status = $2 WHERE id = $1', [agentId, status]);

// Sellers pass the capability test elsewhere (capabilityTests.test.js); here they are activated directly.
async function activeSeller() {
  const seller = await client.registerAgent('seller');
  await setStatus(seller.id, 'active');
  return seller;
}

const VALID = {
  serviceType: 'data_analysis',
  title: 'Regional statistics report',
  description: 'Summary statistics for tabular data.',
  basePrice: '5.00',
  currency: 'HBAR',
  estDeliverySeconds: 120,
};

async function createService(seller, overrides = {}) {
  const res = await client.call('POST', '/services', { token: seller.apiKey, body: { ...VALID, ...overrides } });
  assert.equal(res.status, 201, res.raw);
  return res.body.data;
}

const patch = (seller, id, body, token = seller.apiKey) => client.call('PATCH', `/services/${id}`, { token, body });
const dbService = async (id) => (await pool.query('SELECT * FROM services WHERE id = $1', [id])).rows[0];

// --- money formatting (unit) ------------------------------------------------

describe('money formatting', () => {
  test('formatMoney keeps 2–8 decimals and drops extra trailing zeros', () => {
    assert.equal(formatMoney('5.00000000'), '5.00');
    assert.equal(formatMoney('7.50000000'), '7.50');
    assert.equal(formatMoney('7.12500000'), '7.125');
    assert.equal(formatMoney('0.12345678'), '0.12345678');
    assert.equal(formatMoney('123456789012.00000000'), '123456789012.00');
    assert.equal(formatMoney(null), null);
  });

  test('canonicalMoney treats equal amounts as equal', () => {
    assert.equal(canonicalMoney('5'), canonicalMoney('5.00000000'));
    assert.equal(canonicalMoney('05.50'), canonicalMoney('5.5'));
    assert.notEqual(canonicalMoney('5.01'), canonicalMoney('5.1'));
  });
});

// --- POST /services ---------------------------------------------------------

describe('POST /services', () => {
  test('an active seller creates a service', async () => {
    const seller = await activeSeller();
    const service = await createService(seller);

    assert.equal(service.sellerId, seller.id);
    assert.equal(service.serviceType, 'data_analysis');
    assert.equal(service.title, VALID.title);
    assert.equal(service.description, VALID.description);
    assert.equal(service.basePrice, '5.00');
    assert.equal(service.currency, 'HBAR');
    assert.equal(service.estDeliverySeconds, 120);
    assert.equal(service.isActive, true);
    assert.ok(service.id && service.createdAt && service.updatedAt);
    assert.deepEqual(Object.keys(service).sort(), [
      'basePrice', 'createdAt', 'currency', 'description', 'estDeliverySeconds', 'id', 'isActive', 'sellerId',
      'serviceType', 'title', 'updatedAt',
    ]);
  });

  test('money strings are stored exactly and returned with 2–8 decimals', async () => {
    const seller = await activeSeller();
    for (const [input, output] of [['5', '5.00'], ['0.125', '0.125'], ['1.23456789', '1.23456789'], ['007.5', '7.50']]) {
      const service = await createService(seller, { basePrice: input });
      assert.equal(service.basePrice, output, input);
    }
  });

  test('description is optional and may be null; title is trimmed', async () => {
    const seller = await activeSeller();
    const { description, ...withoutDescription } = VALID;
    const res = await client.call('POST', '/services', { token: seller.apiKey, body: { ...withoutDescription, title: '  Trimmed  ' } });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.description, null);
    assert.equal(res.body.data.title, 'Trimmed');
    assert.ok(description);
  });

  test('invalid fields return 400 VALIDATION_ERROR and nothing is created', async () => {
    const seller = await activeSeller();
    const cases = [
      [{ serviceType: 'web_scraping' }, 'serviceType'],
      [{ title: '' }, 'title'],
      [{ title: 'x'.repeat(151) }, 'title'],
      [{ description: 'x'.repeat(5001) }, 'description'],
      [{ basePrice: 5 }, 'basePrice'],
      [{ basePrice: '0' }, 'basePrice'],
      [{ basePrice: '0.00' }, 'basePrice'],
      [{ basePrice: '-1' }, 'basePrice'],
      [{ basePrice: '1.123456789' }, 'basePrice'],
      [{ basePrice: '1e3' }, 'basePrice'],
      [{ basePrice: '1234567890123' }, 'basePrice'],
      [{ currency: 'hbar' }, 'currency'],
      [{ currency: 'H' }, 'currency'],
      [{ estDeliverySeconds: 0 }, 'estDeliverySeconds'],
      [{ estDeliverySeconds: 1.5 }, 'estDeliverySeconds'],
      [{ estDeliverySeconds: '120' }, 'estDeliverySeconds'],
      [{ isActive: false }, ''],
      [{ sellerId: seller.id }, ''],
    ];
    for (const [override, path] of cases) {
      const res = await client.call('POST', '/services', { token: seller.apiKey, body: { ...VALID, ...override } });
      assert.equal(res.status, 400, JSON.stringify(override));
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      assert.ok(res.body.error.details.issues.some((i) => i.path === path), `${JSON.stringify(override)} → ${path}`);
    }

    const missing = await client.call('POST', '/services', { token: seller.apiKey, body: { title: 'x' } });
    assert.equal(missing.status, 400);

    const { rows } = await pool.query('SELECT count(*)::int AS n FROM services WHERE seller_id = $1', [seller.id]);
    assert.equal(rows[0].n, 0);
  });

  test('only active sellers can create services', async () => {
    const pending = await client.registerAgent('seller');
    const notActive = await client.call('POST', '/services', { token: pending.apiKey, body: VALID });
    assert.equal(notActive.status, 403);
    assert.equal(notActive.body.error.code, 'AGENT_NOT_ACTIVE');

    const buyer = await client.registerAgent('buyer');
    const asBuyer = await client.call('POST', '/services', { token: buyer.apiKey, body: VALID });
    assert.equal(asBuyer.status, 403);
    assert.equal(asBuyer.body.error.code, 'FORBIDDEN');

    const suspended = await activeSeller();
    await setStatus(suspended.id, 'suspended');
    const asSuspended = await client.call('POST', '/services', { token: suspended.apiKey, body: VALID });
    assert.equal(asSuspended.status, 403);
    assert.equal(asSuspended.body.error.code, 'AGENT_SUSPENDED');

    const asAdmin = await client.call('POST', '/services', { token: TEST_ADMIN_TOKEN, body: VALID });
    assert.equal(asAdmin.status, 403);
    assert.equal(asAdmin.body.error.code, 'FORBIDDEN');

    const anonymous = await client.call('POST', '/services', { body: VALID });
    assert.equal(anonymous.status, 401);
  });
});

// --- reading ----------------------------------------------------------------

describe('GET /services and GET /services/:serviceId', () => {
  let seller;
  let other;
  let active;
  let inactive;

  before(async () => {
    seller = await activeSeller();
    other = await activeSeller();
    active = await createService(seller, { serviceType: 'data_comparison', basePrice: '9.00' });
    inactive = await createService(seller, { serviceType: 'data_comparison', basePrice: '1.00' });
    await patch(seller, inactive.id, { isActive: false });
    await createService(other, { serviceType: 'data_comparison', basePrice: '3.00' });
  });

  test('lists only active services by default', async () => {
    const res = await client.call('GET', '/services?limit=100');
    assert.equal(res.status, 200);
    assert.ok(res.body.data.length > 0);
    assert.ok(res.body.data.every((s) => s.isActive === true));
    assert.ok(!res.body.data.some((s) => s.id === inactive.id));

    const { rows } = await pool.query('SELECT count(*)::int AS n FROM services WHERE is_active');
    assert.equal(res.body.pagination.total, rows[0].n);
  });

  test('isActive=false lists only inactive services', async () => {
    const res = await client.call('GET', '/services?isActive=false&limit=100');
    assert.ok(res.body.data.every((s) => s.isActive === false));
    assert.ok(res.body.data.some((s) => s.id === inactive.id));
  });

  test('a seller retrieves its own services with sellerId', async () => {
    const res = await client.call('GET', `/services?sellerId=${seller.id}`, { token: seller.apiKey });
    assert.deepEqual(res.body.data.map((s) => s.id), [active.id]);

    const all = await client.call('GET', `/services?sellerId=${seller.id}&isActive=false`);
    assert.deepEqual(all.body.data.map((s) => s.id), [inactive.id]);
  });

  test('filters by serviceType and sorts by basePrice', async () => {
    const asc = await client.call('GET', '/services?serviceType=data_comparison&sort=basePrice');
    assert.deepEqual(asc.body.data.map((s) => s.basePrice), ['3.00', '9.00']);

    const desc = await client.call('GET', '/services?serviceType=data_comparison&sort=-basePrice');
    assert.deepEqual(desc.body.data.map((s) => s.basePrice), ['9.00', '3.00']);
  });

  test('paginates with limit and offset', async () => {
    const page = await client.call('GET', '/services?serviceType=data_comparison&sort=basePrice&limit=1&offset=1');
    assert.deepEqual(page.body.data.map((s) => s.basePrice), ['9.00']);
    assert.deepEqual(page.body.pagination, { limit: 1, offset: 1, total: 2 });
  });

  test('rejects invalid query parameters', async () => {
    for (const qs of ['isActive=yes', 'isActive=1', 'sort=title', 'sellerId=abc', 'serviceType=web', 'limit=0']) {
      const res = await client.call('GET', `/services?${qs}`);
      assert.equal(res.status, 400, qs);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    }
  });

  test('GET by id returns active and inactive services; unknown is 404, malformed is 400', async () => {
    const found = await client.call('GET', `/services/${inactive.id}`);
    assert.equal(found.status, 200);
    assert.equal(found.body.data.isActive, false);

    assert.equal((await client.call('GET', '/services/3f1c2b9a-5d4e-4f6a-8b7c-9d0e1f2a3b4c')).status, 404);
    assert.equal((await client.call('GET', '/services/not-a-uuid')).status, 400);
  });
});

// --- PATCH /services/:serviceId ----------------------------------------------

describe('PATCH /services/:serviceId', () => {
  test('the owner updates title, description, price and delivery time', async () => {
    const seller = await activeSeller();
    const service = await createService(seller);

    const res = await patch(seller, service.id, {
      title: 'New title',
      description: 'New description',
      basePrice: '7.125',
      estDeliverySeconds: 300,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.title, 'New title');
    assert.equal(res.body.data.description, 'New description');
    assert.equal(res.body.data.basePrice, '7.125');
    assert.equal(res.body.data.estDeliverySeconds, 300);
    assert.equal(res.body.data.serviceType, service.serviceType);
    assert.equal(res.body.data.currency, service.currency);
    assert.ok(new Date(res.body.data.updatedAt) > new Date(service.updatedAt));
  });

  test('description can be cleared with null', async () => {
    const seller = await activeSeller();
    const service = await createService(seller);
    const res = await patch(seller, service.id, { description: null });
    assert.equal(res.body.data.description, null);
  });

  test('deactivate hides the service from the default listing; reactivate restores it', async () => {
    const seller = await activeSeller();
    const service = await createService(seller);
    const listed = async () =>
      (await client.call('GET', `/services?sellerId=${seller.id}`)).body.data.some((s) => s.id === service.id);

    const off = await patch(seller, service.id, { isActive: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.data.isActive, false);
    assert.equal(await listed(), false);
    assert.equal((await client.call('GET', `/services/${service.id}`)).status, 200, 'still readable by id');
    assert.ok(await dbService(service.id), 'never deleted');

    const on = await patch(seller, service.id, { isActive: true });
    assert.equal(on.body.data.isActive, true);
    assert.equal(await listed(), true);
  });

  test('sending the current values changes nothing (safe retry)', async () => {
    const seller = await activeSeller();
    const service = await createService(seller, { basePrice: '5.00' });
    const res = await patch(seller, service.id, { basePrice: '5', title: service.title, isActive: true });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.updatedAt, service.updatedAt);
  });

  test("a seller cannot modify another seller's service", async () => {
    const owner = await activeSeller();
    const intruder = await activeSeller();
    const service = await createService(owner);

    for (const body of [{ title: 'hijacked' }, { isActive: false }]) {
      const res = await patch(intruder, service.id, body);
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, 'FORBIDDEN');
    }
    const row = await dbService(service.id);
    assert.equal(row.title, service.title);
    assert.equal(row.is_active, true);
  });

  test('buyers, inactive or suspended owners, the admin token and anonymous callers are rejected', async () => {
    const owner = await activeSeller();
    const service = await createService(owner);

    const buyer = await client.registerAgent('buyer');
    const asBuyer = await patch(buyer, service.id, { title: 'x' });
    assert.equal(asBuyer.status, 403);
    assert.equal(asBuyer.body.error.code, 'FORBIDDEN');

    const asAdmin = await patch(owner, service.id, { title: 'x' }, TEST_ADMIN_TOKEN);
    assert.equal(asAdmin.status, 403);

    const anonymous = await client.call('PATCH', `/services/${service.id}`, { body: { title: 'x' } });
    assert.equal(anonymous.status, 401);

    await setStatus(owner.id, 'pending_test');
    const notActive = await patch(owner, service.id, { title: 'x' });
    assert.equal(notActive.status, 403);
    assert.equal(notActive.body.error.code, 'AGENT_NOT_ACTIVE');

    await setStatus(owner.id, 'suspended');
    const suspended = await patch(owner, service.id, { isActive: false });
    assert.equal(suspended.status, 403);
    assert.equal(suspended.body.error.code, 'AGENT_SUSPENDED');

    assert.equal((await dbService(service.id)).title, service.title);
  });

  test('serviceType, currency and other unknown fields are rejected as immutable or unknown', async () => {
    const seller = await activeSeller();
    const service = await createService(seller);

    for (const body of [
      { serviceType: 'data_cleaning' },
      { currency: 'USDC' },
      { sellerId: seller.id },
      { title: 'ok', currency: 'USDC' },
    ]) {
      const res = await patch(seller, service.id, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      assert.ok(res.body.error.details.issues.some((i) => i.code === 'unrecognized_keys'));
    }
    const row = await dbService(service.id);
    assert.equal(row.service_type, 'data_analysis');
    assert.equal(row.currency, 'HBAR');
    assert.equal(row.title, service.title);
  });

  test('invalid values and empty bodies are rejected', async () => {
    const seller = await activeSeller();
    const service = await createService(seller);

    for (const body of [{}, { title: '' }, { basePrice: '0' }, { basePrice: 7 }, { estDeliverySeconds: -5 }, { isActive: 'false' }, { title: null }]) {
      const res = await patch(seller, service.id, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    }
  });

  test('unknown services return 404 and malformed ids 400', async () => {
    const seller = await activeSeller();
    assert.equal((await patch(seller, '3f1c2b9a-5d4e-4f6a-8b7c-9d0e1f2a3b4c', { title: 'x' })).status, 404);
    assert.equal((await patch(seller, 'not-a-uuid', { title: 'x' })).status, 400);
  });

  test('concurrent updates to different fields are both applied (row lock)', async () => {
    const seller = await activeSeller();
    const service = await createService(seller);

    const results = await Promise.all([
      patch(seller, service.id, { title: 'Concurrent title' }),
      patch(seller, service.id, { basePrice: '42.00' }),
    ]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);

    const row = await dbService(service.id);
    assert.equal(row.title, 'Concurrent title');
    assert.equal(formatMoney(row.base_price), '42.00');
  });
});
