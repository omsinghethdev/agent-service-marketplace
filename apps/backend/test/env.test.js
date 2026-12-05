import './helpers/testEnv.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEnv, EnvValidationError } from '../src/config/env.js';

const VALID_DB = 'postgresql://user:s3cretPassw0rd@localhost:5432/example';

test('defaults apply when optional variables are missing or empty', () => {
  const env = loadEnv({ DATABASE_URL: VALID_DB, PORT: '', CORS_ORIGIN: '  ' });

  assert.equal(env.NODE_ENV, 'development');
  assert.equal(env.PORT, 3000);
  assert.deepEqual(env.CORS_ORIGIN, ['http://localhost:3000']);
  assert.equal(env.TEST_DATABASE_URL, undefined);
  assert.ok(Object.isFrozen(env));
});

test('CORS_ORIGIN is parsed into a list of exact origins', () => {
  const env = loadEnv({ DATABASE_URL: VALID_DB, CORS_ORIGIN: 'http://localhost:3000, https://dash.example.com' });
  assert.deepEqual(env.CORS_ORIGIN, ['http://localhost:3000', 'https://dash.example.com']);
});

test('CORS_ORIGIN rejects wildcards, paths and non-http origins', () => {
  for (const value of ['*', 'http://localhost:3000/', 'http://localhost:3000/app', 'ftp://example.com', 'localhost']) {
    assert.throws(() => loadEnv({ DATABASE_URL: VALID_DB, CORS_ORIGIN: value }), /CORS_ORIGIN/, value);
  }
});

test('a missing DATABASE_URL fails with a readable message', () => {
  assert.throws(
    () => loadEnv({}),
    (err) => err instanceof EnvValidationError && /DATABASE_URL: is required/.test(err.message),
  );
});

test('invalid values are reported without echoing secrets', () => {
  const secret = 'mysql://admin:TopSecret123@db.internal:3306/prod';
  assert.throws(
    () => loadEnv({ DATABASE_URL: secret, PORT: '99999', NODE_ENV: 'staging' }),
    (err) => {
      assert.ok(err instanceof EnvValidationError);
      assert.match(err.message, /DATABASE_URL: must be a postgres/);
      assert.match(err.message, /PORT:/);
      assert.match(err.message, /NODE_ENV:/);
      assert.doesNotMatch(err.message, /TopSecret123|admin|db\.internal/);
      return true;
    },
  );
});

test('ADMIN_TOKEN is optional but must be at least 32 characters when set', () => {
  assert.equal(loadEnv({ DATABASE_URL: VALID_DB }).ADMIN_TOKEN, undefined);
  assert.equal(loadEnv({ DATABASE_URL: VALID_DB, ADMIN_TOKEN: 'a'.repeat(32) }).ADMIN_TOKEN, 'a'.repeat(32));
  assert.throws(
    () => loadEnv({ DATABASE_URL: VALID_DB, ADMIN_TOKEN: 'short-secret' }),
    (err) => /ADMIN_TOKEN: must be at least 32 characters/.test(err.message) && !err.message.includes('short-secret'),
  );
});

test('capability test settings default to 0.8 and 3, and are validated', () => {
  const defaults = loadEnv({ DATABASE_URL: VALID_DB });
  assert.equal(defaults.CAPABILITY_TEST_PASS_THRESHOLD, 0.8);
  assert.equal(defaults.CAPABILITY_TEST_MAX_PER_HOUR, 3);

  const custom = loadEnv({ DATABASE_URL: VALID_DB, CAPABILITY_TEST_PASS_THRESHOLD: '0.75', CAPABILITY_TEST_MAX_PER_HOUR: '5' });
  assert.equal(custom.CAPABILITY_TEST_PASS_THRESHOLD, 0.75);
  assert.equal(custom.CAPABILITY_TEST_MAX_PER_HOUR, 5);

  for (const value of ['0', '1.5', '0.1234', 'abc']) {
    assert.throws(() => loadEnv({ DATABASE_URL: VALID_DB, CAPABILITY_TEST_PASS_THRESHOLD: value }), /CAPABILITY_TEST_PASS_THRESHOLD/, value);
  }
  for (const value of ['0', '2.5', '-1']) {
    assert.throws(() => loadEnv({ DATABASE_URL: VALID_DB, CAPABILITY_TEST_MAX_PER_HOUR: value }), /CAPABILITY_TEST_MAX_PER_HOUR/, value);
  }
});

test('task award window and sweep interval default to 300 and 10, and are validated', () => {
  const defaults = loadEnv({ DATABASE_URL: VALID_DB });
  assert.equal(defaults.TASK_AWARD_WINDOW_SECONDS, 300);
  assert.equal(defaults.TIME_SWEEP_INTERVAL_SECONDS, 10);

  const custom = loadEnv({ DATABASE_URL: VALID_DB, TASK_AWARD_WINDOW_SECONDS: '60', TIME_SWEEP_INTERVAL_SECONDS: '5' });
  assert.equal(custom.TASK_AWARD_WINDOW_SECONDS, 60);
  assert.equal(custom.TIME_SWEEP_INTERVAL_SECONDS, 5);

  for (const value of ['0', '1.5', '-1', 'abc']) {
    assert.throws(() => loadEnv({ DATABASE_URL: VALID_DB, TASK_AWARD_WINDOW_SECONDS: value }), /TASK_AWARD_WINDOW_SECONDS/, value);
    assert.throws(() => loadEnv({ DATABASE_URL: VALID_DB, TIME_SWEEP_INTERVAL_SECONDS: value }), /TIME_SWEEP_INTERVAL_SECONDS/, value);
  }
});

test('payment provider and order windows default to mock, 120, 600 and 600, and are validated', () => {
  const defaults = loadEnv({ DATABASE_URL: VALID_DB });
  assert.equal(defaults.PAYMENT_PROVIDER, 'mock');
  assert.equal(defaults.ORDER_DELIVERY_GRACE_SECONDS, 120);
  assert.equal(defaults.ORDER_PAYMENT_WINDOW_SECONDS, 600);
  assert.equal(defaults.ORDER_VERIFICATION_WINDOW_SECONDS, 600);

  // x402 stays disabled until the payment spike passes (PRD.md §12).
  assert.throws(
    () => loadEnv({ DATABASE_URL: VALID_DB, PAYMENT_PROVIDER: 'x402' }),
    /PAYMENT_PROVIDER: must be "mock" \(x402 is pending validation/,
  );
  for (const key of ['ORDER_DELIVERY_GRACE_SECONDS', 'ORDER_PAYMENT_WINDOW_SECONDS', 'ORDER_VERIFICATION_WINDOW_SECONDS']) {
    assert.equal(loadEnv({ DATABASE_URL: VALID_DB, [key]: '30' })[key], 30);
    for (const value of ['0', '1.5', 'abc']) {
      assert.throws(() => loadEnv({ DATABASE_URL: VALID_DB, [key]: value }), new RegExp(key), `${key}=${value}`);
    }
  }
});

test('PORT is coerced to an integer', () => {
  assert.equal(loadEnv({ DATABASE_URL: VALID_DB, PORT: '4000' }).PORT, 4000);
  assert.throws(() => loadEnv({ DATABASE_URL: VALID_DB, PORT: 'abc' }), /PORT/);
});
