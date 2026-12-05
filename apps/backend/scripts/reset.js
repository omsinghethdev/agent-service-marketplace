// Usage: node scripts/reset.js --yes [--test]
// Drops all tables in the public schema of the target database, then
// re-applies every migration. Allowed only for agent_marketplace and *_test
// databases, never with NODE_ENV=production. Requires --yes.
import { prepareTarget } from './lib/target.js';
import { migrate, resetDatabase } from './lib/migrator.js';

const args = process.argv.slice(2);

if (!args.includes('--yes')) {
  console.error('db:reset deletes ALL data in the target database. Re-run with --yes to confirm:');
  console.error('  npm run db:reset -- --yes        (development database)');
  console.error('  npm run db:reset:test            (test database)');
  process.exit(1);
}

const db = await prepareTarget(args);

try {
  const { database, dropped } = await resetDatabase({ executor: db.pool, nodeEnv: db.env.NODE_ENV });
  console.log(`Reset ${database}: dropped ${dropped.length} table(s)`);
  const { applied } = await migrate({ executor: db.pool, log: (line) => console.log(`  ${line}`) });
  console.log(`Re-applied ${applied.length} migration(s)`);
} catch (err) {
  console.error(`Reset error: ${err.message}`);
  process.exitCode = 1;
} finally {
  await db.closePool();
}
