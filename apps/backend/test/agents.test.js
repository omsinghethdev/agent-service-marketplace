import { TEST_ADMIN_TOKEN } from './helpers/testEnv.js';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { pool, closePool } from '../src/config/db.js';
import { hashApiKey, generateApiKey, isWellFormedApiKey } from '../src/utils/apiKeys.js';
import { isAdminToken } from '../src/middleware/auth.js';
import { startTestServer } from './helpers/server.js';
import { resetTestDatabase } from './helpers/db.js';

let server;

before(async () => {
  await resetTestDatabase();
  server = await startTestServer(createApp());
});

after(async () => {
  await server.close();
  await closePool();
});

// --- helpers ----------------------------------------------------------------

async function api(method, path, { body, token, headers = {} } = {}) {
  const res = await fetch(`${server.baseUrl}/api/v1${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let counter = 0;
async function register(overrides = {}) {
  counter += 1;
  const role = overrides.role ?? 'buyer';
  const body = {
    name: `Agent ${counter}`,
    role,
    ...(role === 'seller' ? { endpointUrl: `http://localhost:${4000 + counter}` } : {}),
    ...overrides,
  };
  const res = await api('POST', '/agents', { body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { agent: res.body.data.agent, apiKey: res.body.data.apiKey };
}

const dbAgent = async (id) => (await pool.query('SELECT * FROM agents WHERE id = $1', [id])).rows[0];

// --- registration -----------------------------------------------------------

describe('POST /agents (registration)', () => {
  test('registers a buyer as active and returns the API key once', async () => {
    const res = await api('POST', '/agents', { body: { name: '  Buyer One  ', role: 'buyer' } });

    assert.equal(res.status, 201);
    const { agent, apiKey } = res.body.data;
    assert.ok(isWellFormedApiKey(apiKey), 'asm_ + 43 base64url characters');
    assert.equal(agent.name, 'Buyer One');
    assert.equal(agent.role, 'buyer');
    assert.equal(agent.status, 'active');
    assert.equal(agent.apiKeyPrefix, apiKey.slice(0, 8));
    assert.equal(agent.reputation, null);
    assert.equal(agent.lastSeenAt, null);
    assert.equal(agent.online, false);
    assert.equal(agent.identityVerified, false);
    assert.ok(!('apiKeyHash' in agent) && !('api_key_hash' in agent));
  });

  test('stores only the SHA-256 hash, never the raw key', async () => {
    const { agent, apiKey } = await register();
    const row = await dbAgent(agent.id);

    assert.equal(row.api_key_hash, hashApiKey(apiKey));
    assert.equal(row.api_key_prefix, apiKey.slice(0, 8));
    assert.ok(!JSON.stringify(row).includes(apiKey), 'raw key must not appear in the row');
  });

  test('registers a seller as pending_test with a reputation object', async () => {
    const { agent } = await register({
      role: 'seller',
      endpointUrl: 'http://localhost:4001',
      hederaAccountId: '0.0.123456',
      ensName: 'Seller-A.Example.ETH',
      evmAddress: '0xABCDEF0123456789ABCDEF0123456789ABCDEF01',
    });

    assert.equal(agent.status, 'pending_test');
    assert.equal(agent.endpointUrl, 'http://localhost:4001');
    assert.equal(agent.hederaAccountId, '0.0.123456');
    assert.equal(agent.ensName, 'seller-a.example.eth', 'ENS names are lower-cased');
    assert.equal(agent.evmAddress, '0xabcdef0123456789abcdef0123456789abcdef01', 'addresses are lower-cased');
    assert.equal(agent.reputation.score, null);
  });

  test('every registration gets a different key', async () => {
    const a = await register();
    const b = await register();
    assert.notEqual(a.apiKey, b.apiKey);
  });

  test('rejects invalid payloads with VALIDATION_ERROR', async () => {
    const cases = [
      [{ role: 'buyer' }, 'name'],
      [{ name: 'x', role: 'admin' }, 'role'],
      [{ name: 'x', role: 'seller' }, 'endpointUrl'],
      [{ name: 'x', role: 'seller', endpointUrl: 'ftp://host' }, 'endpointUrl'],
      [{ name: 'x', role: 'buyer', hederaAccountId: '123' }, 'hederaAccountId'],
      [{ name: 'x', role: 'buyer', ensName: 'not an ens name' }, 'ensName'],
      [{ name: 'x', role: 'buyer', evmAddress: '0x123' }, 'evmAddress'],
      [{ name: 'x'.repeat(101), role: 'buyer' }, 'name'],
      [{ name: 'x', role: 'buyer', status: 'active' }, ''],
      [{ name: 'x', role: 'buyer', apiKey: 'asm_mine' }, ''],
    ];
    for (const [body, path] of cases) {
      const res = await api('POST', '/agents', { body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      assert.ok(
        res.body.error.details.issues.some((issue) => issue.path === path),
        `expected an issue for "${path}" in ${JSON.stringify(res.body.error.details.issues)}`,
      );
    }
  });

  test('rejects a duplicate ENS name with 409 DUPLICATE_RESOURCE', async () => {
    await register({ ensName: 'dup.example.eth' });
    const res = await api('POST', '/agents', { body: { name: 'x', role: 'buyer', ensName: 'DUP.example.eth' } });

    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'DUPLICATE_RESOURCE');
    assert.deepEqual(res.body.error.details, { field: 'ensName' });
  });
});

// --- authentication ---------------------------------------------------------

describe('authentication', () => {
  test('a valid key authenticates (private fields visible to self)', async () => {
    const { agent, apiKey } = await register();
    const res = await api('GET', `/agents/${agent.id}`, { token: apiKey });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.apiKeyPrefix, apiKey.slice(0, 8));
  });

  test('missing credentials on an authenticated endpoint return 401', async () => {
    const { agent } = await register();
    const res = await api('PATCH', `/agents/${agent.id}`, { body: { name: 'x' } });

    assert.equal(res.status, 401);
    assert.deepEqual(res.body.error, { code: 'UNAUTHORIZED', message: 'Authentication required', details: {} });
  });

  test('malformed, unknown or wrong-scheme credentials return 401 (also on public endpoints)', async () => {
    const { agent } = await register();
    const unknownKey = generateApiKey().apiKey;

    for (const authorization of [
      `Bearer ${unknownKey}`,
      'Bearer not-a-key',
      `Basic ${unknownKey}`,
      'Bearer',
      `Bearer ${unknownKey} extra`,
    ]) {
      const res = await api('GET', `/agents/${agent.id}`, { headers: { authorization } });
      assert.equal(res.status, 401, authorization);
      assert.equal(res.body.error.code, 'UNAUTHORIZED');
      assert.ok(!JSON.stringify(res.body).includes(unknownKey), 'the key is never echoed');
    }
  });

  test('the Bearer scheme is case-insensitive', async () => {
    const { agent, apiKey } = await register();
    const res = await api('GET', `/agents/${agent.id}`, { headers: { authorization: `bearer ${apiKey}` } });
    assert.equal(res.status, 200);
  });

  test('a revoked key (hash no longer stored) returns 401', async () => {
    const { agent, apiKey } = await register();
    await pool.query('UPDATE agents SET api_key_hash = $1 WHERE id = $2', [generateApiKey().hash, agent.id]);

    const res = await api('GET', `/agents/${agent.id}`, { token: apiKey });
    assert.equal(res.status, 401);
  });

  test('a suspended agent can read but gets 403 AGENT_SUSPENDED on writes', async () => {
    const { agent, apiKey } = await register();
    await pool.query("UPDATE agents SET status = 'suspended', status_reason = 'test' WHERE id = $1", [agent.id]);

    const read = await api('GET', `/agents/${agent.id}`, { token: apiKey });
    assert.equal(read.status, 200);
    assert.equal(read.body.data.status, 'suspended');

    const write = await api('PATCH', `/agents/${agent.id}`, { token: apiKey, body: { name: 'new' } });
    assert.equal(write.status, 403);
    assert.equal(write.body.error.code, 'AGENT_SUSPENDED');
  });

  test('a pending_test seller can authenticate', async () => {
    const { agent, apiKey } = await register({ role: 'seller' });
    const res = await api('PATCH', `/agents/${agent.id}`, { token: apiKey, body: { name: 'Seller renamed' } });
    assert.equal(res.status, 200);
  });
});

// --- admin ------------------------------------------------------------------

describe('admin token', () => {
  test('the admin token sees private fields', async () => {
    const { agent, apiKey } = await register();
    const res = await api('GET', `/agents/${agent.id}`, { token: TEST_ADMIN_TOKEN });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.apiKeyPrefix, apiKey.slice(0, 8));
  });

  test('the admin token cannot use agent-only endpoints', async () => {
    const { agent } = await register();
    const res = await api('PATCH', `/agents/${agent.id}`, { token: TEST_ADMIN_TOKEN, body: { name: 'x' } });

    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN');
  });

  test('a near-miss admin token is rejected', async () => {
    const { agent } = await register();
    const res = await api('GET', `/agents/${agent.id}`, { token: `${TEST_ADMIN_TOKEN}x` });
    assert.equal(res.status, 401);
  });

  test('admin access is disabled when ADMIN_TOKEN is not configured', () => {
    assert.equal(isAdminToken(TEST_ADMIN_TOKEN, TEST_ADMIN_TOKEN), true);
    assert.equal(isAdminToken(TEST_ADMIN_TOKEN, undefined), false);
    assert.equal(isAdminToken(TEST_ADMIN_TOKEN, null), false);
    assert.equal(isAdminToken('', ''), false);
    assert.equal(isAdminToken('wrong-token-wrong-token-wrong-token', TEST_ADMIN_TOKEN), false);
  });
});

// --- profiles ---------------------------------------------------------------

describe('GET /agents/:agentId (profiles)', () => {
  test('public and other agents see no private fields', async () => {
    const { agent } = await register();
    const other = await register();

    for (const token of [undefined, other.apiKey]) {
      const res = await api('GET', `/agents/${agent.id}`, { token });
      assert.equal(res.status, 200);
      assert.equal(res.body.data.id, agent.id);
      assert.ok(!('apiKeyPrefix' in res.body.data));
    }
  });

  test('unknown agents return 404 and malformed ids return 400', async () => {
    const missing = await api('GET', '/agents/3f1c2b9a-5d4e-4f6a-8b7c-9d0e1f2a3b4c');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'NOT_FOUND');

    const malformed = await api('GET', '/agents/not-a-uuid');
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.error.code, 'VALIDATION_ERROR');
  });
});

describe('PATCH /agents/:agentId', () => {
  test('an agent updates its own allowed fields; updated_at changes', async () => {
    const { agent, apiKey } = await register({ role: 'seller' });
    const res = await api('PATCH', `/agents/${agent.id}`, {
      token: apiKey,
      body: { name: 'Renamed', endpointUrl: 'https://seller.example.com', hederaAccountId: '0.0.777' },
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.name, 'Renamed');
    assert.equal(res.body.data.endpointUrl, 'https://seller.example.com');
    assert.equal(res.body.data.hederaAccountId, '0.0.777');
    assert.ok(new Date(res.body.data.updatedAt) > new Date(agent.updatedAt));
  });

  test("an agent cannot modify another agent's profile", async () => {
    const victim = await register();
    const attacker = await register();
    const res = await api('PATCH', `/agents/${victim.agent.id}`, { token: attacker.apiKey, body: { name: 'pwned' } });

    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'FORBIDDEN');
    assert.equal((await dbAgent(victim.agent.id)).name, victim.agent.name);
  });

  test('role, status, keys and unknown fields cannot be changed; empty bodies are rejected', async () => {
    const { agent, apiKey } = await register();
    for (const body of [{ role: 'seller' }, { status: 'active' }, { apiKeyPrefix: 'x' }, { reputationScore: 99 }, {}]) {
      const res = await api('PATCH', `/agents/${agent.id}`, { token: apiKey, body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    }
  });

  test('a seller cannot clear its endpointUrl; a buyer can clear optional fields', async () => {
    const seller = await register({ role: 'seller' });
    const res = await api('PATCH', `/agents/${seller.agent.id}`, { token: seller.apiKey, body: { endpointUrl: null } });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.details.issues[0].path, 'endpointUrl');

    const buyer = await register({ hederaAccountId: '0.0.5' });
    const cleared = await api('PATCH', `/agents/${buyer.agent.id}`, { token: buyer.apiKey, body: { hederaAccountId: null } });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.data.hederaAccountId, null);
  });

  test('changing an identity field resets identityVerified; unchanged values do not', async () => {
    const { agent, apiKey } = await register({ ensName: 'verified.example.eth' });
    await pool.query('UPDATE agents SET identity_verified = true, identity_verified_at = now() WHERE id = $1', [agent.id]);

    const same = await api('PATCH', `/agents/${agent.id}`, { token: apiKey, body: { ensName: 'VERIFIED.example.eth' } });
    assert.equal(same.body.data.identityVerified, true, 'same value after normalisation');

    const nameOnly = await api('PATCH', `/agents/${agent.id}`, { token: apiKey, body: { name: 'Still verified' } });
    assert.equal(nameOnly.body.data.identityVerified, true);

    const changed = await api('PATCH', `/agents/${agent.id}`, { token: apiKey, body: { evmAddress: `0x${'1'.repeat(40)}` } });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.data.identityVerified, false);
    assert.equal(changed.body.data.identityVerifiedAt, null);
  });

  test('changing to an ENS name owned by another agent returns 409', async () => {
    await register({ ensName: 'taken.example.eth' });
    const { agent, apiKey } = await register();
    const res = await api('PATCH', `/agents/${agent.id}`, { token: apiKey, body: { ensName: 'taken.example.eth' } });

    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'DUPLICATE_RESOURCE');
  });

  test('hederaAccountId is locked while a delivered order has a pending payment', async () => {
    const buyer = await register({ hederaAccountId: '0.0.100' });
    const seller = await register({ role: 'seller', hederaAccountId: '0.0.200' });

    // Fixture rows inserted directly: orders/transactions APIs come in later steps.
    const task = (await pool.query(
      `INSERT INTO tasks (buyer_id, service_type, title, max_budget, currency, bidding_deadline, award_deadline, delivery_deadline)
       VALUES ($1, 'data_analysis', 't', 10, 'HBAR', now() - interval '3 minutes', now() - interval '2 minutes', now() + interval '10 minutes')
       RETURNING id`, [buyer.agent.id])).rows[0];
    const bid = (await pool.query(
      `INSERT INTO bids (task_id, seller_id, price, currency, est_delivery_seconds, status)
       VALUES ($1, $2, 5, 'HBAR', 60, 'accepted') RETURNING id`, [task.id, seller.agent.id])).rows[0];
    const order = (await pool.query(
      `INSERT INTO orders (task_id, bid_id, buyer_id, seller_id, agreed_price, currency, status, delivery_due_at, delivery_grace_until)
       VALUES ($1, $2, $3, $4, 5, 'HBAR', 'delivered', now(), now() + interval '2 minutes') RETURNING id`,
      [task.id, bid.id, buyer.agent.id, seller.agent.id])).rows[0];
    await pool.query(
      `INSERT INTO transactions (order_id, payer_id, payee_id, amount, currency, provider, network, payment_reference, status)
       VALUES ($1, $2, $3, 5, 'HBAR', 'x402', 'hedera-testnet', '0.0.100-1-1', 'pending')`,
      [order.id, buyer.agent.id, seller.agent.id]);

    const blocked = await api('PATCH', `/agents/${seller.agent.id}`, { token: seller.apiKey, body: { hederaAccountId: '0.0.999' } });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, 'INVALID_STATE_TRANSITION');

    const otherField = await api('PATCH', `/agents/${seller.agent.id}`, { token: seller.apiKey, body: { name: 'ok' } });
    assert.equal(otherField.status, 200, 'other fields stay editable');

    const unchanged = await api('PATCH', `/agents/${seller.agent.id}`, { token: seller.apiKey, body: { hederaAccountId: '0.0.200' } });
    assert.equal(unchanged.status, 200, 'sending the current value is not a change');
  });
});

// --- heartbeat --------------------------------------------------------------

describe('heartbeat (lastSeenAt / online)', () => {
  test('authenticated requests set lastSeenAt and online; updated_at is untouched', async () => {
    const { agent, apiKey } = await register();
    const before = await dbAgent(agent.id);
    assert.equal(before.last_seen_at, null);

    const res = await api('GET', `/agents/${agent.id}`, { token: apiKey });
    assert.ok(res.body.data.lastSeenAt);
    assert.equal(res.body.data.online, true);

    const after = await dbAgent(agent.id);
    assert.ok(after.last_seen_at instanceof Date);
    assert.equal(after.updated_at.getTime(), before.updated_at.getTime(), 'heartbeat does not change updated_at');
  });

  test('writes at most once per 10 seconds', async () => {
    const { agent, apiKey } = await register();
    await api('GET', `/agents/${agent.id}`, { token: apiKey });
    const first = (await dbAgent(agent.id)).last_seen_at;

    await api('GET', `/agents/${agent.id}`, { token: apiKey });
    assert.equal((await dbAgent(agent.id)).last_seen_at.getTime(), first.getTime(), 'no write within 10 s');

    await pool.query("UPDATE agents SET last_seen_at = now() - interval '11 seconds' WHERE id = $1", [agent.id]);
    await api('GET', `/agents/${agent.id}`, { token: apiKey });
    assert.ok((await dbAgent(agent.id)).last_seen_at > first, 'written again after 10 s');
  });

  test('an agent not seen for over 30 seconds is reported offline', async () => {
    const { agent } = await register();
    await pool.query("UPDATE agents SET last_seen_at = now() - interval '31 seconds' WHERE id = $1", [agent.id]);

    const res = await api('GET', `/agents/${agent.id}`);
    assert.equal(res.body.data.online, false);
  });

  test('public requests and failed authentication do not record a heartbeat', async () => {
    const { agent } = await register();
    await api('GET', `/agents/${agent.id}`);
    await api('GET', `/agents/${agent.id}`, { token: generateApiKey().apiKey });
    assert.equal((await dbAgent(agent.id)).last_seen_at, null);
  });
});

// --- listing ----------------------------------------------------------------

describe('GET /agents (discovery)', () => {
  test('filters by role and status, paginates, and hides private fields from the public', async () => {
    const res = await api('GET', '/agents?role=seller&status=pending_test&limit=2&offset=0');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 2);
    assert.equal(res.body.pagination.limit, 2);
    assert.equal(res.body.pagination.offset, 0);

    const { rows } = await pool.query("SELECT count(*)::int AS n FROM agents WHERE role = 'seller' AND status = 'pending_test'");
    assert.equal(res.body.pagination.total, rows[0].n);
    for (const agent of res.body.data) {
      assert.equal(agent.role, 'seller');
      assert.equal(agent.status, 'pending_test');
      assert.ok(!('apiKeyPrefix' in agent));
    }
  });

  test('sorts by createdAt descending by default and supports ascending', async () => {
    const desc = (await api('GET', '/agents?limit=100')).body.data.map((a) => a.createdAt);
    assert.deepEqual(desc, [...desc].sort().reverse());

    const asc = (await api('GET', '/agents?limit=100&sort=createdAt')).body.data.map((a) => a.createdAt);
    assert.deepEqual(asc, [...asc].sort());
  });

  test('the caller sees its own private fields in the list', async () => {
    const { agent, apiKey } = await register();
    const res = await api('GET', '/agents?limit=100', { token: apiKey });
    const own = res.body.data.find((a) => a.id === agent.id);
    const others = res.body.data.filter((a) => a.id !== agent.id);

    assert.equal(own.apiKeyPrefix, apiKey.slice(0, 8));
    assert.ok(others.every((a) => !('apiKeyPrefix' in a)));
  });

  test('filters sellers by active service type', async () => {
    const seller = await register({ role: 'seller' });
    await pool.query(
      `INSERT INTO services (seller_id, service_type, title, base_price, currency, est_delivery_seconds)
       VALUES ($1, 'data_comparison', 'Compare', 3, 'HBAR', 60)`,
      [seller.agent.id],
    );

    const res = await api('GET', '/agents?serviceType=data_comparison');
    assert.deepEqual(res.body.data.map((a) => a.id), [seller.agent.id]);
  });

  test('rejects invalid query parameters', async () => {
    for (const qs of ['limit=0', 'limit=101', 'offset=-1', 'sort=name', 'role=admin', 'serviceType=web']) {
      const res = await api('GET', `/agents?${qs}`);
      assert.equal(res.status, 400, qs);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    }
  });
});
