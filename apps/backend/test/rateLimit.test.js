import './helpers/testEnv.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { startTestServer } from './helpers/server.js';
import { createFixedWindowCounter, createWriteRateLimit } from '../src/middleware/rateLimit.js';

// Per-IP write limits (API_SPEC.md §1.10). No database access is needed: every
// request here is either rejected by the limiter or fails validation or auth
// before any query runs.

// testEnv.js turns the limits off for the other suites; this file sets small
// limits before the app (and its env) is loaded.
process.env.RATE_LIMIT_WRITES_PER_MINUTE = '5';
process.env.RATE_LIMIT_REGISTRATIONS_PER_HOUR = '2';
process.env.TRUST_PROXY = '0';
// Loaded after the variables above: src/config/env.js reads them once.
const { createApp } = await import('../src/app.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');

const post = (baseUrl, path, body = {}, headers = {}) =>
  fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

// ---- Counter (fake clock) ----

describe('fixed-window counter', () => {
  test('allows `limit` hits per window, then reports the seconds until the window resets', () => {
    let time = 0;
    const counter = createFixedWindowCounter({ limit: 2, windowMs: 60_000, now: () => time });
    assert.deepEqual(counter.hit('a'), { allowed: true, retryAfterSeconds: 60 });
    assert.equal(counter.hit('a').allowed, true);
    time = 15_500;
    assert.deepEqual(counter.hit('a'), { allowed: false, retryAfterSeconds: 45 });
    assert.equal(counter.hit('b').allowed, true, 'other addresses have their own window');
    time = 60_000;
    assert.equal(counter.hit('a').allowed, true, 'a new window starts after windowMs');
  });

  test('tracks at most maxKeys addresses, dropping expired and then the oldest entries', () => {
    let time = 0;
    const counter = createFixedWindowCounter({ limit: 1, windowMs: 1_000, now: () => time, maxKeys: 3 });
    for (const key of ['a', 'b', 'c']) counter.hit(key);
    counter.hit('d');
    assert.ok(counter.size() <= 3);
    time = 5_000;
    counter.hit('e');
    assert.equal(counter.size(), 1, 'expired windows are pruned');
  });
});

// ---- Through the real app ----

describe('write limits on /api/v1', () => {
  let server;
  before(async () => { server = await startTestServer(createApp()); });
  after(async () => { await server.close(); });

  test('GET requests are never limited', async () => {
    for (let i = 0; i < 12; i += 1) {
      const res = await fetch(`${server.baseUrl}/api/v1/health`);
      assert.equal(res.status, 200);
    }
  });

  test('POST /agents: the registration limit returns 429 RATE_LIMITED with retryAfterSeconds and Retry-After', async () => {
    // Invalid bodies still count: the limiter runs before validation.
    for (let i = 0; i < 2; i += 1) {
      const res = await post(server.baseUrl, '/api/v1/agents', { role: 'nobody' });
      assert.equal(res.status, 400);
    }
    for (const path of ['/api/v1/agents', '/api/v1/agents/', '/api/v1/AGENTS']) {
      const res = await post(server.baseUrl, path, { role: 'nobody' });
      assert.equal(res.status, 429, path);
      const body = await res.json();
      assert.equal(body.error.code, 'RATE_LIMITED');
      assert.match(body.error.message, /registrations/);
      assert.ok(Number.isInteger(body.error.details.retryAfterSeconds));
      assert.ok(body.error.details.retryAfterSeconds > 0 && body.error.details.retryAfterSeconds <= 3600);
      assert.equal(res.headers.get('retry-after'), String(body.error.details.retryAfterSeconds));
    }
  });

  test('all write requests share the per-minute limit; X-Forwarded-For is ignored when TRUST_PROXY=0', async () => {
    // The three blocked registrations above already used 2 of the 5 writes
    // (blocked registrations are not counted as writes).
    const results = [];
    for (let i = 0; i < 4; i += 1) {
      // A spoofed X-Forwarded-For must not open a new window.
      const res = await post(server.baseUrl, '/api/v1/tasks', {}, { 'x-forwarded-for': `203.0.113.${i}` });
      results.push(res.status);
    }
    assert.deepEqual(results, [401, 401, 401, 429]);

    const patch = await fetch(`${server.baseUrl}/api/v1/services/00000000-0000-0000-0000-000000000000`, { method: 'PATCH' });
    assert.equal(patch.status, 429);
    assert.equal((await patch.json()).error.details.retryAfterSeconds <= 60, true);

    // Reads keep working while writes are limited.
    assert.equal((await fetch(`${server.baseUrl}/api/v1/health`)).status, 200);
  });
});

// ---- trust proxy (TRUST_PROXY=1, as behind Render) ----

describe('behind one trusted proxy', () => {
  let server;
  before(async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(createWriteRateLimit({ writesPerMinute: 1, registrationsPerHour: 0 }));
    app.post('/w', (req, res) => res.json({ ip: req.ip }));
    app.use(errorHandler);
    server = await startTestServer(app);
  });
  after(async () => { await server.close(); });

  test('each client address (last X-Forwarded-For entry) has its own window; a spoofed first entry does not help', async () => {
    const send = (xff) => post(server.baseUrl, '/w', {}, { 'x-forwarded-for': xff });

    const first = await send('198.51.100.1');
    assert.equal(first.status, 200);
    assert.equal((await first.json()).ip, '198.51.100.1');
    assert.equal((await send('198.51.100.1')).status, 429);

    // The proxy appends the real client address; earlier entries are client-supplied.
    assert.equal((await send('10.9.9.9, 198.51.100.1')).status, 429);

    assert.equal((await send('198.51.100.2')).status, 200, 'a different client is not affected');
  });

  test('a limit of 0 disables the counter', async () => {
    const app = express();
    app.use(createWriteRateLimit({ writesPerMinute: 0, registrationsPerHour: 0 }));
    app.post('/w', (req, res) => res.json({ ok: true }));
    const open = await startTestServer(app);
    try {
      for (let i = 0; i < 10; i += 1) assert.equal((await post(open.baseUrl, '/w')).status, 200);
    } finally {
      await open.close();
    }
  });
});
