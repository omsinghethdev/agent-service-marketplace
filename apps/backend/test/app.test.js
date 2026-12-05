import './helpers/testEnv.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { startTestServer } from './helpers/server.js';

let server;

before(async () => {
  server = await startTestServer(createApp());
});

after(async () => {
  await server.close();
});

test('GET /api/v1/health keeps its documented flat contract', async () => {
  const res = await fetch(`${server.baseUrl}/api/v1/health`);

  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);

  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ['service', 'status', 'timestamp']);
  assert.equal(body.status, 'ok');
  assert.equal(body.service, 'agent-marketplace-backend');
  assert.equal(new Date(body.timestamp).toISOString(), body.timestamp);
});

test('unknown routes return a JSON 404 in the standard error format', async () => {
  const res = await fetch(`${server.baseUrl}/api/v1/does-not-exist`);

  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), {
    error: { code: 'NOT_FOUND', message: 'Route GET /api/v1/does-not-exist not found', details: {} },
  });
});

test('malformed JSON bodies return 400 VALIDATION_ERROR', async () => {
  const res = await fetch(`${server.baseUrl}/api/v1/health`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"broken": ',
  });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), {
    error: { code: 'VALIDATION_ERROR', message: 'Malformed JSON request body', details: {} },
  });
});

test('bodies over 100kb return 400 VALIDATION_ERROR', async () => {
  const res = await fetch(`${server.baseUrl}/api/v1/health`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ blob: 'x'.repeat(120 * 1024) }),
  });

  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.code, 'VALIDATION_ERROR');
  assert.equal(body.error.message, 'Request body too large');
});

test('CORS headers are sent only for allowlisted origins', async () => {
  const allowed = await fetch(`${server.baseUrl}/api/v1/health`, {
    headers: { origin: 'http://localhost:3000' },
  });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:3000');

  const blocked = await fetch(`${server.baseUrl}/api/v1/health`, {
    headers: { origin: 'http://evil.example' },
  });
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);
});

test('the X-Powered-By header is not sent', async () => {
  const res = await fetch(`${server.baseUrl}/api/v1/health`);
  assert.equal(res.headers.get('x-powered-by'), null);
});
