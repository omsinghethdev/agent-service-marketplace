import pg from 'pg';
import { env } from './env.js';

// Shared PostgreSQL pool and helpers. No application tables are defined here;
// the schema is created by migrations (DATABASE_SCHEMA.md).

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

// Without this listener an error on an idle client (for example the server
// restarting) would crash the process. pg discards the broken client itself.
pool.on('error', (err) => {
  console.error(`[db] idle client error: ${err.code ?? ''} ${err.message}`.trim());
});

export function query(text, params) {
  return pool.query(text, params);
}

// Runs fn(client) inside BEGIN/COMMIT. Rolls back and rethrows on failure.
// The client is always released; if ROLLBACK itself fails, the client is
// destroyed instead of being returned to the pool in an unknown state.
export async function withTransaction(fn, executor = pool) {
  const client = await executor.connect();
  let releaseError;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      releaseError = rollbackError;
    }
    throw err;
  } finally {
    client.release(releaseError);
  }
}

export async function checkDatabaseConnection() {
  const { rows } = await pool.query(
    "SELECT current_database() AS database, current_setting('server_version') AS version",
  );
  return rows[0];
}

// Safe description of the target database for logs: host, port and database
// name only. Never includes the user name or password.
export function describeDatabaseTarget(url = env.DATABASE_URL) {
  try {
    const { hostname, port, pathname } = new URL(url);
    return `${hostname}:${port || 5432}/${decodeURIComponent(pathname.slice(1))}`;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

let poolClosed = false;

export async function closePool() {
  if (poolClosed) return;
  poolClosed = true;
  await pool.end();
}
