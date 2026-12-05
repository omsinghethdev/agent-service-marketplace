import './helpers/testEnv.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { z } from 'zod';
import { validate } from '../src/middleware/validate.js';
import { notFound } from '../src/middleware/notFound.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { AppError } from '../src/utils/AppError.js';
import { startTestServer } from './helpers/server.js';

// A throwaway app that exercises the shared middleware. These routes exist
// only in this test, not in the real application.
function buildTestApp() {
  const app = express();
  app.use(express.json());

  app.post(
    '/items/:id',
    validate({
      params: z.object({ id: z.uuid() }),
      query: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }),
      body: z.object({ name: z.string().min(1), price: z.string().regex(/^\d+(\.\d+)?$/) }),
    }),
    (req, res) => {
      res.json({ validated: req.validated, rawQueryLimit: req.query.limit ?? null });
    },
  );

  app.get('/app-error', () => {
    throw new AppError('BIDDING_CLOSED', 'Bidding has closed', { taskId: 'abc' });
  });

  app.get('/sync-crash', () => {
    throw new Error('secret internal detail');
  });

  app.get('/async-crash', async () => {
    await Promise.resolve();
    throw new Error('secret async detail');
  });

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

let server;

before(async () => {
  server = await startTestServer(buildTestApp());
});

after(async () => {
  await server.close();
});

const VALID_ID = '3f1c2b9a-5d4e-4f6a-8b7c-9d0e1f2a3b4c';

test('validate stores parsed and coerced input on req.validated', async () => {
  const res = await fetch(`${server.baseUrl}/items/${VALID_ID}?limit=5`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Report', price: '7.50' }),
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.validated, {
    params: { id: VALID_ID },
    query: { limit: 5 },
    body: { name: 'Report', price: '7.50' },
  });
  // The raw query string value is untouched (Express 5 req.query is read-only).
  assert.equal(body.rawQueryLimit, '5');
});

test('validate applies schema defaults', async () => {
  const res = await fetch(`${server.baseUrl}/items/${VALID_ID}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Report', price: '1' }),
  });

  assert.equal(res.status, 200);
  assert.equal((await res.json()).validated.query.limit, 20);
});

test('invalid input returns 400 VALIDATION_ERROR listing every issue', async () => {
  const res = await fetch(`${server.baseUrl}/items/not-a-uuid?limit=500`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ price: 7.5 }),
  });

  assert.equal(res.status, 400);
  const { error } = await res.json();
  assert.equal(error.code, 'VALIDATION_ERROR');
  assert.equal(error.message, 'Request validation failed');

  const located = error.details.issues.map((issue) => `${issue.location}:${issue.path}`).sort();
  assert.deepEqual(located, ['body:name', 'body:price', 'params:id', 'query:limit']);
  for (const issue of error.details.issues) {
    assert.equal(typeof issue.message, 'string');
    assert.equal(typeof issue.code, 'string');
  }
});

test('a missing JSON body is validated as an empty object', async () => {
  const res = await fetch(`${server.baseUrl}/items/${VALID_ID}`, { method: 'POST' });

  assert.equal(res.status, 400);
  const { error } = await res.json();
  assert.deepEqual(error.details.issues.map((issue) => issue.path).sort(), ['name', 'price']);
});

test('AppError is returned with its mapped status, code and details', async () => {
  const res = await fetch(`${server.baseUrl}/app-error`);

  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), {
    error: { code: 'BIDDING_CLOSED', message: 'Bidding has closed', details: { taskId: 'abc' } },
  });
});

test('unexpected synchronous errors return a generic 500 without internal details', async () => {
  const res = await fetch(`${server.baseUrl}/sync-crash`);

  assert.equal(res.status, 500);
  const body = await res.json();
  assert.deepEqual(body, {
    error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred', details: {} },
  });
  assert.doesNotMatch(JSON.stringify(body), /secret/);
});

test('rejected async handlers reach the error handler (Express 5)', async () => {
  const res = await fetch(`${server.baseUrl}/async-crash`);

  assert.equal(res.status, 500);
  assert.equal((await res.json()).error.code, 'INTERNAL_ERROR');
});

test('AppError rejects codes that are not in API_SPEC.md §1.6', () => {
  assert.throws(() => new AppError('MADE_UP_CODE', 'x'), TypeError);
});
