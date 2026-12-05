// Import after ./testEnv.js. Rebuilds the TEST database schema from migrations.
import { pool } from '../../src/config/db.js';
import { migrate, resetDatabase } from '../../scripts/lib/migrator.js';

export async function resetTestDatabase() {
  await resetDatabase({ executor: pool, nodeEnv: 'test' });
  return migrate({ executor: pool });
}

// Runs fn(client) inside a transaction that is always rolled back, so tests
// can insert fixture rows without leaving data behind.
export async function inRollback(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}
