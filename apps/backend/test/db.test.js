import './helpers/testEnv.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  pool,
  query,
  withTransaction,
  checkDatabaseConnection,
  describeDatabaseTarget,
  closePool,
} from '../src/config/db.js';

after(async () => {
  await closePool();
});

// --- Integration tests against agent_marketplace_test (no tables are created) ---

test('connects to the test database, never the development database', async () => {
  const { database, version } = await checkDatabaseConnection();
  assert.equal(database, 'agent_marketplace_test');
  assert.match(version, /^\d+/);
});

test('query helper runs parameterized queries', async () => {
  const { rows } = await query('SELECT $1::int + $2::int AS sum', [2, 3]);
  assert.equal(rows[0].sum, 5);
});

test('withTransaction commits and returns the callback result', async () => {
  const result = await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT txid_current() AS txid');
    return rows[0].txid;
  });
  assert.ok(result);
  assert.equal(pool.idleCount, pool.totalCount, 'client returned to the pool');
});

test('withTransaction rolls back and rethrows; the pool stays usable', async () => {
  const failure = new Error('boom');

  await assert.rejects(
    withTransaction(async (client) => {
      // Temporary table: session-scoped, dropped at transaction end, not an application table.
      await client.query('CREATE TEMP TABLE tx_probe (v int) ON COMMIT DROP');
      await client.query('INSERT INTO tx_probe VALUES (1)');
      throw failure;
    }),
    (err) => err === failure,
  );

  assert.equal(pool.idleCount, pool.totalCount, 'client returned to the pool');
  const { rows } = await query("SELECT to_regclass('pg_temp.tx_probe') AS t");
  assert.equal(rows[0].t, null);
});

test('describeDatabaseTarget never includes credentials', () => {
  const described = describeDatabaseTarget('postgresql://alice:hunter2@db.local:6543/shop');
  assert.equal(described, 'db.local:6543/shop');
  assert.equal(describeDatabaseTarget(), 'localhost:5432/agent_marketplace_test');
});

// --- Unit tests with a fake pool: exact BEGIN/COMMIT/ROLLBACK/release behaviour ---

function fakePool({ failOn } = {}) {
  const calls = [];
  const released = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql === failOn) throw new Error(`${sql} failed`);
      return { rows: [] };
    },
    release(err) {
      released.push(err);
    },
  };
  return { calls, released, executor: { connect: async () => client } };
}

test('success path issues BEGIN, COMMIT and releases once', async () => {
  const fake = fakePool();
  const result = await withTransaction(async () => 'ok', fake.executor);

  assert.equal(result, 'ok');
  assert.deepEqual(fake.calls, ['BEGIN', 'COMMIT']);
  assert.deepEqual(fake.released, [undefined]);
});

test('failure path issues ROLLBACK, rethrows and releases once', async () => {
  const fake = fakePool();
  const failure = new Error('fn failed');

  await assert.rejects(withTransaction(async () => { throw failure; }, fake.executor), (err) => err === failure);
  assert.deepEqual(fake.calls, ['BEGIN', 'ROLLBACK']);
  assert.deepEqual(fake.released, [undefined]);
});

test('a failed COMMIT triggers ROLLBACK and rethrows the COMMIT error', async () => {
  const fake = fakePool({ failOn: 'COMMIT' });

  await assert.rejects(withTransaction(async () => 'ok', fake.executor), /COMMIT failed/);
  assert.deepEqual(fake.calls, ['BEGIN', 'COMMIT', 'ROLLBACK']);
  assert.deepEqual(fake.released, [undefined]);
});

test('a failed ROLLBACK destroys the client instead of reusing it', async () => {
  const fake = fakePool({ failOn: 'ROLLBACK' });
  const failure = new Error('fn failed');

  await assert.rejects(withTransaction(async () => { throw failure; }, fake.executor), (err) => err === failure);
  assert.equal(fake.released.length, 1);
  assert.match(fake.released[0].message, /ROLLBACK failed/);
});

test('closePool is safe to call more than once', async () => {
  await closePool();
  await closePool();
});
