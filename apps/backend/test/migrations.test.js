import './helpers/testEnv.js';
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm, rename, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pool, closePool } from '../src/config/db.js';
import {
  MIGRATIONS_DIR,
  MigrationError,
  loadMigrations,
  migrate,
  getStatus,
  resetDatabase,
  assertResettable,
} from '../scripts/lib/migrator.js';
import { resetTestDatabase, inRollback } from './helpers/db.js';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

after(async () => {
  await closePool();
});

// ---------------------------------------------------------------------------
// 001_initial_schema.sql against agent_marketplace_test
// ---------------------------------------------------------------------------

// Expected columns in order: "name type", "!" = NOT NULL (DATABASE_SCHEMA.md §3).
const EXPECTED_COLUMNS = {
  agents: [
    'id uuid!', 'name varchar(100)!', 'role varchar(10)!', 'status varchar(20)!', 'status_reason text',
    'endpoint_url text', 'hedera_account_id varchar(30)', 'ens_name varchar(255)', 'evm_address varchar(42)',
    'identity_verified boolean!', 'identity_verified_at timestamptz', 'api_key_hash char(64)!',
    'api_key_prefix varchar(12)!', 'last_seen_at timestamptz', 'reputation_score numeric(5,2)',
    'created_at timestamptz!', 'updated_at timestamptz!',
  ],
  capability_tests: [
    'id uuid!', 'agent_id uuid!', 'service_type varchar(30)!', 'challenge jsonb!', 'expected_result jsonb!',
    'tolerance numeric(6,4)!', 'pass_threshold numeric(4,3)!', 'submitted_result jsonb', 'score numeric(4,3)',
    'passed boolean', 'status varchar(20)!', 'issued_at timestamptz!', 'graded_at timestamptz',
  ],
  services: [
    'id uuid!', 'seller_id uuid!', 'service_type varchar(30)!', 'title varchar(150)!', 'description text',
    'base_price numeric(20,8)!', 'currency varchar(10)!', 'est_delivery_seconds integer!', 'is_active boolean!',
    'created_at timestamptz!', 'updated_at timestamptz!',
  ],
  tasks: [
    'id uuid!', 'buyer_id uuid!', 'client_reference varchar(100)', 'service_type varchar(30)!',
    'title varchar(150)!', 'description text', 'input_spec jsonb!', 'max_budget numeric(20,8)!',
    'currency varchar(10)!', 'bidding_deadline timestamptz!', 'award_deadline timestamptz!',
    'delivery_deadline timestamptz!', 'status varchar(20)!', 'created_at timestamptz!', 'updated_at timestamptz!',
  ],
  bids: [
    'id uuid!', 'task_id uuid!', 'seller_id uuid!', 'service_id uuid', 'price numeric(20,8)!',
    'currency varchar(10)!', 'est_delivery_seconds integer!', 'message text', 'status varchar(20)!',
    'created_at timestamptz!', 'updated_at timestamptz!',
  ],
  orders: [
    'id uuid!', 'task_id uuid!', 'bid_id uuid!', 'buyer_id uuid!', 'seller_id uuid!',
    'agreed_price numeric(20,8)!', 'currency varchar(10)!', 'status varchar(20)!', 'selection_rationale text',
    'delivery_due_at timestamptz!', 'delivery_grace_until timestamptz!', 'started_at timestamptz',
    'deliverable_url text', 'deliverable_hash varchar(80)', 'delivered_at timestamptz', 'delivered_late boolean!',
    'payment_due_at timestamptz', 'paid_at timestamptz', 'verification_due_at timestamptz',
    'verification_passed boolean', 'verification_details jsonb', 'verified_at timestamptz',
    'auto_completed boolean!', 'completed_at timestamptz', 'failure_reason varchar(30)', 'failed_at timestamptz',
    'cancelled_at timestamptz', 'created_at timestamptz!', 'updated_at timestamptz!',
  ],
  transactions: [
    'id uuid!', 'order_id uuid!', 'payer_id uuid!', 'payee_id uuid!', 'reported_by uuid',
    'amount numeric(20,8)!', 'currency varchar(10)!', 'provider varchar(10)!', 'network varchar(30)!',
    'payment_reference varchar(120)!', 'hedera_transaction_id varchar(100)', 'x402_payload jsonb',
    'status varchar(20)!', 'failure_reason text', 'confirmation_attempts integer!', 'last_checked_at timestamptz',
    'confirmed_at timestamptz', 'created_at timestamptz!', 'updated_at timestamptz!',
  ],
  reviews: [
    'id uuid!', 'order_id uuid!', 'reviewer_id uuid!', 'reviewee_id uuid!', 'rating smallint!', 'comment text',
    'created_at timestamptz!',
  ],
};

const EXPECTED_INDEXES = [
  'agents_role_status_idx', 'agents_reputation_score_idx',
  'capability_tests_one_open_per_agent',
  'services_service_type_active_idx', 'services_seller_id_idx',
  'tasks_status_bidding_deadline_idx', 'tasks_status_award_deadline_idx', 'tasks_buyer_id_idx',
  'bids_one_live_per_seller_task', 'bids_task_id_idx', 'bids_seller_id_idx',
  'orders_seller_id_status_idx', 'orders_buyer_id_status_idx', 'orders_status_grace_idx',
  'orders_status_payment_due_idx', 'orders_status_verification_due_idx',
  'transactions_one_live_per_order', 'transactions_order_id_idx', 'transactions_payer_id_idx',
  'transactions_payee_id_idx', 'transactions_pending_checked_idx',
  'reviews_reviewee_id_idx',
];

const TYPE_ALIASES = [
  [/^varchar/, 'character varying'],
  [/^char\(/, 'character('],
  [/^timestamptz$/, 'timestamp with time zone'],
];

function parseExpected(spec) {
  const notNull = spec.endsWith('!');
  const [name, ...typeParts] = spec.replace(/!$/, '').split(' ');
  let type = typeParts.join(' ');
  for (const [pattern, replacement] of TYPE_ALIASES) type = type.replace(pattern, replacement);
  return { name, type, notNull };
}

describe('001_initial_schema on the test database', () => {
  before(async () => {
    await resetTestDatabase();
  });

  test('records the migration in schema_migrations with its checksum', async () => {
    const sql = await readFile(path.join(MIGRATIONS_DIR, '001_initial_schema.sql'), 'utf8');
    const { rows } = await pool.query('SELECT version, filename, checksum, applied_at FROM schema_migrations');

    assert.equal(rows.length, 1);
    assert.equal(rows[0].version, 1);
    assert.equal(rows[0].filename, '001_initial_schema.sql');
    assert.equal(rows[0].checksum, sha256(sql));
    assert.ok(rows[0].applied_at instanceof Date);
  });

  test('creates exactly the documented tables (plus schema_migrations)', async () => {
    const { rows } = await pool.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    assert.deepEqual(rows.map((r) => r.tablename), [...Object.keys(EXPECTED_COLUMNS), 'schema_migrations'].sort());
  });

  test('every column matches DATABASE_SCHEMA.md (name, type, nullability, order)', async () => {
    const { rows } = await pool.query(
      `SELECT c.relname AS table_name, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
              a.attnotnull AS not_null
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY c.relname, a.attnum`,
    );

    for (const [table, specs] of Object.entries(EXPECTED_COLUMNS)) {
      const actual = rows
        .filter((r) => r.table_name === table)
        .map((r) => ({ name: r.name, type: r.type, notNull: r.not_null }));
      assert.deepEqual(actual, specs.map(parseExpected), `columns of ${table}`);
    }
  });

  test('creates every documented index', async () => {
    const { rows } = await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'public'");
    const names = new Set(rows.map((r) => r.indexname));
    for (const index of EXPECTED_INDEXES) assert.ok(names.has(index), `missing index ${index}`);
  });

  test('every foreign key uses ON DELETE RESTRICT', async () => {
    const { rows } = await pool.query(
      "SELECT conname, confdeltype FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace",
    );
    // capability_tests 1 + services 1 + tasks 1 + bids 3 + orders 4 + transactions 4 + reviews 3
    assert.equal(rows.length, 17);
    for (const row of rows) assert.equal(row.confdeltype, 'r', `${row.conname} must be RESTRICT`);
  });

  test('running the migrations again applies nothing', async () => {
    const result = await migrate({ executor: pool });
    assert.deepEqual(result, { applied: [], alreadyApplied: 1 });

    const status = await getStatus({ executor: pool });
    assert.deepEqual(status.pending, []);
    assert.deepEqual(status.applied.map((a) => a.filename), ['001_initial_schema.sql']);
  });

  describe('constraints and defaults (inside rolled-back transactions)', () => {
    let n = 0;
    const keyHash = () => sha256(`key-${process.pid}-${n++}`);

    async function seed(client) {
      const insertAgent = async (role, endpoint) =>
        (
          await client.query(
            `INSERT INTO agents (name, role, status, endpoint_url, api_key_hash, api_key_prefix)
             VALUES ($1, $2, 'active', $3, $4, 'asm_test') RETURNING id`,
            [`${role} agent`, role, endpoint, keyHash()],
          )
        ).rows[0].id;

      const buyer = await insertAgent('buyer', null);
      const seller = await insertAgent('seller', 'http://localhost:4001');
      const seller2 = await insertAgent('seller', 'http://localhost:4002');

      const task = (
        await client.query(
          `INSERT INTO tasks (buyer_id, service_type, title, max_budget, currency,
                              bidding_deadline, award_deadline, delivery_deadline)
           VALUES ($1, 'data_analysis', 'Analyse', 10, 'HBAR',
                   now() + interval '1 minute', now() + interval '2 minutes', now() + interval '10 minutes')
           RETURNING id, status, input_spec`,
          [buyer],
        )
      ).rows[0];

      const bid = (
        await client.query(
          `INSERT INTO bids (task_id, seller_id, price, currency, est_delivery_seconds)
           VALUES ($1, $2, 7.5, 'HBAR', 90) RETURNING id, status, price`,
          [task.id, seller],
        )
      ).rows[0];

      const order = (
        await client.query(
          `INSERT INTO orders (task_id, bid_id, buyer_id, seller_id, agreed_price, currency,
                               delivery_due_at, delivery_grace_until)
           VALUES ($1, $2, $3, $4, 7.5, 'HBAR', now() + interval '5 minutes', now() + interval '7 minutes')
           RETURNING id, status, delivered_late, auto_completed`,
          [task.id, bid.id, buyer, seller],
        )
      ).rows[0];

      return { buyer, seller, seller2, task, bid, order };
    }

    async function expectViolation(client, constraint, sql, params = []) {
      await client.query('SAVEPOINT expect_violation');
      await assert.rejects(client.query(sql, params), (err) => {
        assert.equal(err.constraint, constraint, `expected ${constraint}, got ${err.constraint} (${err.message})`);
        return true;
      });
      await client.query('ROLLBACK TO SAVEPOINT expect_violation');
    }

    test('defaults: statuses, flags, input_spec, and NUMERIC returned as strings', async () => {
      await inRollback(async (client) => {
        const { task, bid, order } = await seed(client);
        assert.equal(task.status, 'open');
        assert.deepEqual(task.input_spec, {});
        assert.equal(bid.status, 'pending');
        assert.equal(bid.price, '7.50000000');
        assert.equal(order.status, 'created');
        assert.equal(order.delivered_late, false);
        assert.equal(order.auto_completed, false);
      });
    });

    test('agents: role, status, seller endpoint, unique keys', async () => {
      await inRollback(async (client) => {
        const insert = `INSERT INTO agents (name, role, status, endpoint_url, api_key_hash, api_key_prefix, ens_name)
                        VALUES ('x', $1, $2, $3, $4, 'asm_x', $5)`;
        await expectViolation(client, 'agents_role_check', insert, ['admin', 'active', null, keyHash(), null]);
        await expectViolation(client, 'agents_status_check', insert, ['buyer', 'deleted', null, keyHash(), null]);
        await expectViolation(client, 'agents_seller_endpoint_check', insert, ['seller', 'pending_test', null, keyHash(), null]);

        const hash = keyHash();
        await client.query(insert, ['buyer', 'active', null, hash, 'a.eth']);
        await expectViolation(client, 'agents_api_key_hash_key', insert, ['buyer', 'active', null, hash, null]);
        await expectViolation(client, 'agents_ens_name_key', insert, ['buyer', 'active', null, keyHash(), 'a.eth']);
      });
    });

    test('capability_tests: only one open test per seller', async () => {
      await inRollback(async (client) => {
        const { seller } = await seed(client);
        const insert = `INSERT INTO capability_tests (agent_id, service_type, challenge, expected_result, status)
                        VALUES ($1, 'data_analysis', '{}', '{}', $2) RETURNING id, tolerance, pass_threshold`;

        const first = (await client.query(insert, [seller, 'issued'])).rows[0];
        assert.equal(first.tolerance, '0.0100');
        assert.equal(first.pass_threshold, '0.800');
        await expectViolation(client, 'capability_tests_one_open_per_agent', insert, [seller, 'issued']);

        await client.query("UPDATE capability_tests SET status = 'graded' WHERE id = $1", [first.id]);
        await client.query(insert, [seller, 'issued']);
      });
    });

    test('tasks: deadline ordering, service type, client_reference uniqueness', async () => {
      await inRollback(async (client) => {
        const { buyer } = await seed(client);
        const insert = `INSERT INTO tasks (buyer_id, client_reference, service_type, title, max_budget, currency,
                                           bidding_deadline, award_deadline, delivery_deadline)
                        VALUES ($1, $2, $3, 't', 5, 'HBAR', now() + $4::interval, now() + $5::interval, now() + $6::interval)`;

        await expectViolation(client, 'tasks_deadlines_check', insert,
          [buyer, null, 'data_analysis', '2 minutes', '1 minute', '10 minutes']);
        await expectViolation(client, 'tasks_service_type_check', insert,
          [buyer, null, 'web_scraping', '1 minute', '2 minutes', '10 minutes']);

        await client.query(insert, [buyer, 'brief-1', 'data_analysis', '1 minute', '2 minutes', '10 minutes']);
        await expectViolation(client, 'tasks_buyer_client_reference_key', insert,
          [buyer, 'brief-1', 'data_analysis', '1 minute', '2 minutes', '10 minutes']);

        // NULL client references never conflict.
        await client.query(insert, [buyer, null, 'data_analysis', '1 minute', '2 minutes', '10 minutes']);
        await client.query(insert, [buyer, null, 'data_analysis', '1 minute', '2 minutes', '10 minutes']);
      });
    });

    test('bids: one live bid per seller per task; may bid again after withdrawing', async () => {
      await inRollback(async (client) => {
        const { task, seller2 } = await seed(client);
        const insert = `INSERT INTO bids (task_id, seller_id, price, currency, est_delivery_seconds)
                        VALUES ($1, $2, 6, 'HBAR', 60) RETURNING id`;

        const first = (await client.query(insert, [task.id, seller2])).rows[0];
        await expectViolation(client, 'bids_one_live_per_seller_task', insert, [task.id, seller2]);

        await client.query("UPDATE bids SET status = 'withdrawn' WHERE id = $1", [first.id]);
        await client.query(insert, [task.id, seller2]);
      });
    });

    test('orders: one per task and bid, valid status and failure reason', async () => {
      await inRollback(async (client) => {
        const { order, task, bid, buyer, seller, seller2 } = await seed(client);
        const insertOrder = `INSERT INTO orders (task_id, bid_id, buyer_id, seller_id, agreed_price, currency,
                                                 delivery_due_at, delivery_grace_until)
                             VALUES ($1, $2, $3, $4, 1, 'HBAR', now(), now())`;

        await expectViolation(client, 'orders_status_check',
          "UPDATE orders SET status = 'rejected' WHERE id = $1", [order.id]);
        await expectViolation(client, 'orders_failure_reason_check',
          "UPDATE orders SET failure_reason = 'SOMETHING' WHERE id = $1", [order.id]);

        // Second order for the same task (different bid) → task uniqueness.
        const otherBid = (await client.query(
          `INSERT INTO bids (task_id, seller_id, price, currency, est_delivery_seconds)
           VALUES ($1, $2, 5, 'HBAR', 60) RETURNING id`, [task.id, seller2])).rows[0];
        await expectViolation(client, 'orders_task_id_key', insertOrder, [task.id, otherBid.id, buyer, seller2]);

        // Same bid on a different task → bid uniqueness.
        const otherTask = (await client.query(
          `INSERT INTO tasks (buyer_id, service_type, title, max_budget, currency, bidding_deadline, award_deadline, delivery_deadline)
           VALUES ($1, 'data_analysis', 't2', 5, 'HBAR', now(), now() + interval '1 minute', now() + interval '2 minutes')
           RETURNING id`, [buyer])).rows[0];
        await expectViolation(client, 'orders_bid_id_key', insertOrder, [otherTask.id, bid.id, buyer, seller]);
      });
    });

    test('transactions: one live settlement per order; unique references', async () => {
      await inRollback(async (client) => {
        const { order, buyer, seller } = await seed(client);
        const insert = `INSERT INTO transactions (order_id, payer_id, payee_id, amount, currency, provider, network,
                                                  payment_reference, status)
                        VALUES ($1, $2, $3, 7.5, 'HBAR', $4, $5, $6, $7) RETURNING id`;

        await expectViolation(client, 'transactions_provider_check', insert,
          [order.id, buyer, seller, 'paypal', 'mock', 'ref-0', 'pending']);
        await expectViolation(client, 'transactions_network_check', insert,
          [order.id, buyer, seller, 'mock', 'ethereum', 'ref-0', 'pending']);

        const first = (await client.query(insert, [order.id, buyer, seller, 'mock', 'mock', 'ref-1', 'pending'])).rows[0];
        await expectViolation(client, 'transactions_one_live_per_order', insert,
          [order.id, buyer, seller, 'mock', 'mock', 'ref-2', 'confirmed']);

        await client.query("UPDATE transactions SET status = 'failed' WHERE id = $1", [first.id]);
        await expectViolation(client, 'transactions_payment_reference_key', insert,
          [order.id, buyer, seller, 'mock', 'mock', 'ref-1', 'pending']);
        await client.query(insert, [order.id, buyer, seller, 'mock', 'mock', 'ref-2', 'confirmed']);
      });
    });

    test('reviews: rating 1–5, one per order', async () => {
      await inRollback(async (client) => {
        const { order, buyer, seller } = await seed(client);
        const insert = 'INSERT INTO reviews (order_id, reviewer_id, reviewee_id, rating) VALUES ($1, $2, $3, $4)';

        await expectViolation(client, 'reviews_rating_check', insert, [order.id, buyer, seller, 6]);
        await client.query(insert, [order.id, buyer, seller, 5]);
        await expectViolation(client, 'reviews_order_id_key', insert, [order.id, buyer, seller, 4]);
      });
    });

    test('foreign keys reject unknown references and block deletes (RESTRICT)', async () => {
      await inRollback(async (client) => {
        const { buyer } = await seed(client);
        await expectViolation(client, 'tasks_buyer_id_fkey',
          `INSERT INTO tasks (buyer_id, service_type, title, max_budget, currency, bidding_deadline, award_deadline, delivery_deadline)
           VALUES (gen_random_uuid(), 'data_analysis', 't', 1, 'HBAR', now(), now() + interval '1 minute', now() + interval '2 minutes')`);
        // Several foreign keys reference this agent; any of them may report first.
        await client.query('SAVEPOINT delete_agent');
        await assert.rejects(client.query('DELETE FROM agents WHERE id = $1', [buyer]), (err) => {
          assert.equal(err.code, '23503', 'foreign_key_violation');
          assert.match(err.constraint, /_fkey$/);
          return true;
        });
        await client.query('ROLLBACK TO SAVEPOINT delete_agent');
      });
    });

    test('rolled-back fixtures leave the tables empty', async () => {
      const { rows } = await pool.query(
        `SELECT (SELECT count(*) FROM agents) + (SELECT count(*) FROM tasks) + (SELECT count(*) FROM orders) AS total`,
      );
      assert.equal(Number(rows[0].total), 0);
    });
  });
});

// ---------------------------------------------------------------------------
// Runner behaviour with fixture migrations in an isolated schema
// ---------------------------------------------------------------------------

describe('migration runner (isolated fixture schema)', () => {
  const schema = `migrator_fixture_${process.pid}`;
  let client;
  let executor;
  let dir;

  before(async () => {
    client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    // The runner never releases this shared client; release is a no-op.
    executor = { connect: async () => ({ query: (...args) => client.query(...args), release: () => {} }) };
  });

  beforeEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = await mkdtemp(path.join(tmpdir(), 'asm-migrations-'));
  });

  after(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const write = (name, sql) => writeFile(path.join(dir, name), sql);
  const exists = async (table) => (await client.query('SELECT to_regclass($1) AS t', [table])).rows[0].t !== null;
  const appliedVersions = async () =>
    (await client.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map((r) => r.version);

  test('applies pending migrations in order and is idempotent', async () => {
    await write('001_create_widgets.sql', 'CREATE TABLE widgets (id int PRIMARY KEY);');
    await write('002_add_widget_name.sql', 'ALTER TABLE widgets ADD COLUMN name text;');
    const log = [];

    assert.deepEqual(await migrate({ executor, dir, log: (line) => log.push(line) }), {
      applied: ['001_create_widgets.sql', '002_add_widget_name.sql'],
      alreadyApplied: 0,
    });
    assert.deepEqual(log, ['Applied 001_create_widgets.sql', 'Applied 002_add_widget_name.sql']);
    assert.deepEqual(await appliedVersions(), [1, 2]);

    await write('003_create_gizmos.sql', 'CREATE TABLE gizmos (id int);');
    assert.deepEqual(await migrate({ executor, dir }), { applied: ['003_create_gizmos.sql'], alreadyApplied: 2 });
    assert.deepEqual(await migrate({ executor, dir }), { applied: [], alreadyApplied: 3 });
  });

  test('a failing migration is rolled back and not recorded; earlier ones stay applied', async () => {
    await write('001_create_widgets.sql', 'CREATE TABLE widgets (id int);');
    await write('002_broken.sql', 'CREATE TABLE gadgets (id int);\nSELECT * FROM table_that_does_not_exist;');

    await assert.rejects(migrate({ executor, dir }), (err) => {
      assert.ok(err instanceof MigrationError);
      assert.match(err.message, /"002_broken\.sql" failed and was rolled back/);
      return true;
    });
    assert.deepEqual(await appliedVersions(), [1]);
    assert.equal(await exists('widgets'), true);
    assert.equal(await exists('gadgets'), false, 'partial DDL from the failed file must be rolled back');
  });

  test('detects an applied migration that was modified', async () => {
    await write('001_create_widgets.sql', 'CREATE TABLE widgets (id int);');
    await migrate({ executor, dir });

    await write('001_create_widgets.sql', 'CREATE TABLE widgets (id bigint);');
    await assert.rejects(migrate({ executor, dir }), /was modified after it was applied/);
    await assert.rejects(getStatus({ executor, dir }), /was modified after it was applied/);
  });

  test('detects an applied migration that was renamed or deleted', async () => {
    await write('001_create_widgets.sql', 'CREATE TABLE widgets (id int);');
    await migrate({ executor, dir });

    await rename(path.join(dir, '001_create_widgets.sql'), path.join(dir, '001_widgets.sql'));
    await assert.rejects(migrate({ executor, dir }), /was renamed to "001_widgets\.sql"/);

    await rm(path.join(dir, '001_widgets.sql'));
    await assert.rejects(migrate({ executor, dir }), /is missing from the migrations directory/);
  });

  test('rejects invalid filenames, gaps and duplicate versions', async () => {
    await write('1_bad.sql', 'SELECT 1;');
    await assert.rejects(loadMigrations(dir), /Invalid migration filename "1_bad\.sql"/);
    await rm(path.join(dir, '1_bad.sql'));

    await write('001_a.sql', 'SELECT 1;');
    await write('003_c.sql', 'SELECT 1;');
    await assert.rejects(loadMigrations(dir), /expected 002 but found "003_c\.sql"/);
    await rm(path.join(dir, '003_c.sql'));

    await write('001_b.sql', 'SELECT 1;');
    await assert.rejects(loadMigrations(dir), /expected 002 but found "001_b\.sql"/);
  });

  test('getStatus reports pending migrations before the first run', async () => {
    await write('001_create_widgets.sql', 'CREATE TABLE widgets (id int);');
    assert.deepEqual(await getStatus({ executor, dir }), { applied: [], pending: ['001_create_widgets.sql'] });
  });

  test('resetDatabase drops only tables in the current schema', async () => {
    await write('001_create_widgets.sql', 'CREATE TABLE widgets (id int);');
    await migrate({ executor, dir });

    const result = await resetDatabase({ executor, nodeEnv: 'test' });
    assert.equal(result.schema, schema);
    assert.deepEqual(result.dropped, ['schema_migrations', 'widgets']);
    assert.equal(await exists('widgets'), false);

    // The real schema in public is untouched.
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'");
    assert.equal(rows[0].n, 9);
  });

  test('the repository migrations directory is valid', async () => {
    const migrations = await loadMigrations();
    assert.deepEqual(migrations.map((m) => m.filename), ['001_initial_schema.sql']);
  });
});

describe('reset safety guard', () => {
  test('allows the development database and *_test databases', () => {
    assert.doesNotThrow(() => assertResettable({ database: 'agent_marketplace', nodeEnv: 'development' }));
    assert.doesNotThrow(() => assertResettable({ database: 'agent_marketplace_test', nodeEnv: 'test' }));
  });

  test('refuses any other database and any production environment', () => {
    for (const database of ['postgres', 'smartcity', 'voice_to_profile', 'agent_marketplace_prod']) {
      assert.throws(() => assertResettable({ database, nodeEnv: 'development' }), /Refusing to reset database/);
    }
    assert.throws(
      () => assertResettable({ database: 'agent_marketplace', nodeEnv: 'production' }),
      /NODE_ENV=production/,
    );
  });
});
