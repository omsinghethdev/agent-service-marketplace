import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Plain-SQL migration runner (DATABASE_SCHEMA.md §8).
// Every function takes an `executor` with a pg-Pool-like connect(), so the
// runner can be pointed at any database or schema (tests use an isolated schema).

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

const FILENAME_PATTERN = /^(\d{3})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;

// Arbitrary constant identifying this project's migration lock (pg_advisory_lock).
const MIGRATION_LOCK_KEY = 48230001;

const RESETTABLE_DATABASES = ['agent_marketplace'];

const CREATE_TRACKING_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER      PRIMARY KEY,
    filename   VARCHAR(255) NOT NULL UNIQUE,
    checksum   CHAR(64)     NOT NULL,
    applied_at TIMESTAMPTZ  NOT NULL DEFAULT now()
  )`;

export class MigrationError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'MigrationError';
  }
}

const pad = (version) => String(version).padStart(3, '0');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// Reads NNN_name.sql files, sorted. Versions must start at 001 with no gaps or duplicates.
export async function loadMigrations(dir = MIGRATIONS_DIR) {
  const filenames = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
  const migrations = [];

  for (const filename of filenames) {
    const match = FILENAME_PATTERN.exec(filename);
    if (!match) {
      throw new MigrationError(`Invalid migration filename "${filename}" (expected NNN_lowercase_name.sql)`);
    }
    const sql = await readFile(path.join(dir, filename), 'utf8');
    migrations.push({ version: Number(match[1]), filename, sql, checksum: sha256(sql) });
  }

  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new MigrationError(
        `Migration versions must be sequential from 001: expected ${pad(index + 1)} but found "${migration.filename}"`,
      );
    }
  });

  return migrations;
}

// Holds a session-level advisory lock on one dedicated client so concurrent
// runs cannot interleave. If unlocking fails, the client is destroyed (which
// also releases the lock).
async function withMigrationLock(executor, fn) {
  const client = await executor.connect();
  let releaseError;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      return await fn(client);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch((err) => {
        releaseError = err;
      });
    }
  } finally {
    client.release(releaseError);
  }
}

async function readApplied(client) {
  const { rows } = await client.query(
    'SELECT version, filename, checksum, applied_at FROM schema_migrations ORDER BY version',
  );
  return rows;
}

// Applied migrations must be an unchanged prefix of the files on disk.
function verifyApplied(applied, migrations) {
  applied.forEach((row, index) => {
    if (row.version !== index + 1) {
      throw new MigrationError(`schema_migrations is not contiguous: expected version ${pad(index + 1)}, found ${pad(row.version)}`);
    }
    const file = migrations[index];
    if (!file) {
      throw new MigrationError(`Applied migration "${row.filename}" is missing from the migrations directory`);
    }
    if (file.filename !== row.filename) {
      throw new MigrationError(`Applied migration "${row.filename}" was renamed to "${file.filename}"`);
    }
    if (file.checksum !== row.checksum) {
      throw new MigrationError(
        `Applied migration "${row.filename}" was modified after it was applied (checksum mismatch). ` +
          'Add a new migration instead of editing an applied one.',
      );
    }
  });
}

// Applies pending migrations in order, each in its own transaction together
// with its schema_migrations row. Stops at the first failure.
export async function migrate({ executor, dir = MIGRATIONS_DIR, log = () => {} }) {
  const migrations = await loadMigrations(dir);

  return withMigrationLock(executor, async (client) => {
    await client.query(CREATE_TRACKING_TABLE);
    const applied = await readApplied(client);
    verifyApplied(applied, migrations);

    const pending = migrations.slice(applied.length);
    for (const migration of pending) {
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query('INSERT INTO schema_migrations (version, filename, checksum) VALUES ($1, $2, $3)', [
          migration.version,
          migration.filename,
          migration.checksum,
        ]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw new MigrationError(`Migration "${migration.filename}" failed and was rolled back: ${err.message}`, {
          cause: err,
        });
      }
      log(`Applied ${migration.filename}`);
    }

    return { applied: pending.map((m) => m.filename), alreadyApplied: applied.length };
  });
}

export async function getStatus({ executor, dir = MIGRATIONS_DIR }) {
  const migrations = await loadMigrations(dir);

  return withMigrationLock(executor, async (client) => {
    const { rows } = await client.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS exists");
    const applied = rows[0].exists ? await readApplied(client) : [];
    verifyApplied(applied, migrations);

    return {
      applied: applied.map((row) => ({ filename: row.filename, appliedAt: row.applied_at })),
      pending: migrations.slice(applied.length).map((m) => m.filename),
    };
  });
}

// Only the project's development database and *_test databases may be reset.
export function assertResettable({ database, nodeEnv }) {
  if (nodeEnv === 'production') {
    throw new MigrationError('Refusing to reset a database while NODE_ENV=production');
  }
  if (!RESETTABLE_DATABASES.includes(database) && !database.endsWith('_test')) {
    throw new MigrationError(
      `Refusing to reset database "${database}": only ${RESETTABLE_DATABASES.join(', ')} or *_test databases can be reset`,
    );
  }
}

// Drops every table in the current schema (normally public), including
// schema_migrations. The database itself and other schemas are untouched.
export async function resetDatabase({ executor, nodeEnv }) {
  return withMigrationLock(executor, async (client) => {
    const { rows } = await client.query('SELECT current_database() AS database, current_schema() AS schema');
    const { database, schema } = rows[0];
    assertResettable({ database, nodeEnv });

    await client.query('BEGIN');
    try {
      const { rows: tables } = await client.query(
        'SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename',
      );
      for (const { tablename } of tables) {
        await client.query(`DROP TABLE IF EXISTS "${tablename.replaceAll('"', '""')}" CASCADE`);
      }
      await client.query('COMMIT');
      return { database, schema, dropped: tables.map((t) => t.tablename) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  });
}
