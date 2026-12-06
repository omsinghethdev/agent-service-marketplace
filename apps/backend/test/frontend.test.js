import './helpers/testEnv.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createApp } from '../src/app.js';
import { startTestServer } from './helpers/server.js';

// The dashboard (apps/frontend) is served by the backend with express.static
// (ARCHITECTURE.md §3.4). No database access is needed in this file.

const FRONTEND = new URL('../../frontend/', import.meta.url);
let server;
let appSource;

before(async () => {
  server = await startTestServer(createApp());
  appSource = await readFile(new URL('app.js', FRONTEND), 'utf8');
});

after(async () => {
  await server.close();
});

// ---- Static serving ----

test('GET / serves the dashboard HTML with its script, stylesheet and mock-payment disclosure', async () => {
  const res = await fetch(`${server.baseUrl}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /<script src="\.\/app\.js" defer>/);
  assert.match(html, /<link rel="stylesheet" href="\.\/styles\.css"/);
  assert.match(html, /MOCK PAYMENTS/);
  assert.match(html, /NO REAL VALUE/);
});

test('GET /app.js serves the dashboard JavaScript', async () => {
  const res = await fetch(`${server.baseUrl}/app.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /javascript/);
  assert.equal(await res.text(), appSource);
});

test('GET /styles.css serves the stylesheet', async () => {
  const res = await fetch(`${server.baseUrl}/styles.css`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/css/);
});

test('unknown non-API paths still return the standard JSON 404', async () => {
  for (const path of ['/does-not-exist.html', '/agents', '/frontend/app.js']) {
    const res = await fetch(`${server.baseUrl}${path}`);
    assert.equal(res.status, 404, path);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await res.json(), {
      error: { code: 'NOT_FOUND', message: `Route GET ${path} not found`, details: {} },
    });
  }
});

test('static files are read-only: POST / returns the JSON 404', async () => {
  const res = await fetch(`${server.baseUrl}/`, { method: 'POST' });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, 'NOT_FOUND');
});

test('backend source files are not exposed through the static route', async () => {
  for (const path of ['/../backend/.env', '/%2e%2e/backend/.env', '/..%2fbackend%2f.env']) {
    const res = await fetch(`${server.baseUrl}${path}`);
    assert.notEqual(res.status, 200, path);
    assert.doesNotMatch(await res.text(), /DATABASE_URL|ADMIN_TOKEN/, path);
  }
});

test('API routes are matched before the static files and keep their JSON contracts', async () => {
  const health = await fetch(`${server.baseUrl}/api/v1/health`);
  assert.equal(health.status, 200);
  assert.match(health.headers.get('content-type'), /application\/json/);
  assert.equal((await health.json()).status, 'ok');

  const missing = await fetch(`${server.baseUrl}/api/v1/app.js`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, 'NOT_FOUND');

  // Admin-only data still needs credentials when the dashboard is served.
  const orders = await fetch(`${server.baseUrl}/api/v1/orders`);
  assert.equal(orders.status, 401);
  assert.equal((await orders.json()).error.code, 'UNAUTHORIZED');
});

// ---- Dashboard JavaScript (source-level checks) ----
// app.js runs against the page as soon as it loads, so it is not imported here.
// These tests check its API usage in the source and run its pure money and
// escaping helpers in an isolated VM context. Page behaviour is covered by the
// browser checklist in docs/DASHBOARD_CHECKLIST.md.

test('dashboard is read-only: one fetch call, no HTTP method other than the default GET', () => {
  assert.equal((appSource.match(/\bfetch\(/g) || []).length, 1);
  assert.doesNotMatch(appSource, /\bmethod\s*:/);
  assert.doesNotMatch(appSource, /XMLHttpRequest|sendBeacon|WebSocket|EventSource/);
});

test('dashboard calls only documented GET endpoints, query parameters and sort fields', () => {
  // API_SPEC.md §4–§10: list endpoints, their filters and sort whitelists.
  const documented = {
    '/agents': { params: ['limit', 'offset', 'sort'], sort: ['createdAt', 'lastSeenAt', 'reputationScore'] },
    '/agents/:id': { params: [], sort: [] },
    '/services': { params: ['limit', 'offset', 'sort'], sort: ['createdAt', 'basePrice'] },
    '/tasks': { params: ['status', 'limit', 'offset', 'sort'], sort: ['createdAt', 'biddingDeadline'] },
    '/tasks/:id/bids': { params: ['status', 'limit', 'offset', 'sort'], sort: ['createdAt', 'price', 'estDeliverySeconds'] },
    '/orders': { params: ['status', 'limit', 'offset', 'sort'], sort: ['createdAt', 'updatedAt'] },
    '/transactions': { params: ['status', 'limit', 'offset', 'sort'], sort: ['createdAt', 'confirmedAt'] },
  };
  const calls = [...appSource.matchAll(/\b(?:loadPage|loadList|api)\((['`])(\/.*?)\1/g)].map((m) => m[2]);
  assert.ok(calls.length >= 10, `expected the dashboard's API calls, found ${calls.length}`);

  for (const raw of calls) {
    // `${kind}` is 'orders' or 'transactions' (loadAdminData); other placeholders are IDs or numbers.
    const variants = raw.includes('${kind}') ? ['orders', 'transactions'].map((k) => raw.replace('${kind}', k)) : [raw];
    for (const call of variants) {
      const [rawPath, query = ''] = call.split('?');
      const path = rawPath.replace(/\$\{[^}]*\}/g, ':id');
      const rule = documented[path];
      assert.ok(rule, `undocumented endpoint in app.js: ${call}`);
      for (const [key, value] of new URLSearchParams(query)) {
        assert.ok(rule.params.includes(key), `undocumented query parameter "${key}" in ${call}`);
        if (key === 'sort') assert.ok(rule.sort.includes(value.replace(/^-/, '')), `sort field not allowed: ${call}`);
        if (key === 'limit') assert.ok(Number(value) >= 1 && Number(value) <= 100, `limit out of range: ${call}`);
      }
    }
  }
});

test('the admin token is sent only on admin requests and kept in sessionStorage only', () => {
  assert.match(appSource, /if \(admin && state\.adminToken\) headers\.set\('Authorization', `Bearer \$\{state\.adminToken\}`\)/);
  assert.doesNotMatch(appSource, /localStorage|document\.cookie/);
  const keys = [...appSource.matchAll(/sessionStorage\.\w+\('([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(keys)], ['asm-admin-token']);
  // Every admin-only resource is requested with { admin: true }.
  for (const line of appSource.split('\n').filter((l) => /loadPage\([`'][^`']*(\/bids|\/orders|\/transactions|\$\{kind\})/.test(l))) {
    assert.match(line, /\{ admin: true \}/, line.trim());
  }
});

// Runs named top-level declarations from app.js in an isolated context.
function loadHelpers(names) {
  const pieces = names.map((name) => {
    const fn = appSource.match(new RegExp(`^function ${name}\\([^]*?\\n\\}`, 'm'));
    const constant = appSource.match(new RegExp(`^const ${name} = .*;$`, 'm'));
    assert.ok(fn || constant, `helper ${name} not found in app.js`);
    return (fn || constant)[0];
  });
  const context = vm.createContext({});
  vm.runInContext(`${pieces.join('\n')}\nthis.exports = { ${names.join(', ')} };`, context);
  return context.exports;
}

test('settled volume uses exact decimal arithmetic (no floating point)', () => {
  const { toUnits, fromUnits } = loadHelpers(['MONEY_SCALE', 'toUnits', 'fromUnits']);
  const sum = (amounts) => fromUnits(amounts.reduce((total, amount) => total + toUnits(amount), 0n));
  assert.equal(sum(['0.1', '0.2']), '0.30'); // 0.30000000000000004 with floats
  assert.equal(sum(['7.50', '4.20']), '11.70');
  assert.equal(sum(['0.00000001', '0.00000002']), '0.00000003');
  assert.equal(sum(['999999999999.99999999', '0.00000001']), '1000000000000.00');
  assert.equal(sum(['5']), '5.00');
  assert.equal(sum([]), '0.00');
  for (const bad of ['1e3', '-1', '1.123456789', '', 'abc', null, undefined]) assert.equal(toUnits(bad), null, String(bad));
});

test('escapeHtml neutralises HTML in API values', () => {
  const { escapeHtml } = loadHelpers(['escapeHtml']);
  assert.equal(escapeHtml('<img src=x onerror="a()">&\''), '&lt;img src=x onerror=&quot;a()&quot;&gt;&amp;&#39;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
});
