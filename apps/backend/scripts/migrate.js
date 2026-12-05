// Usage: node scripts/migrate.js [up|status] [--test]
//   up (default)  apply pending migrations
//   status        list applied and pending migrations
//   --test        target TEST_DATABASE_URL instead of DATABASE_URL
import { prepareTarget } from './lib/target.js';
import { migrate, getStatus } from './lib/migrator.js';

const args = process.argv.slice(2);
const command = args.find((arg) => !arg.startsWith('--')) ?? 'up';

if (!['up', 'status'].includes(command)) {
  console.error(`Unknown command "${command}". Usage: node scripts/migrate.js [up|status] [--test]`);
  process.exit(1);
}

const db = await prepareTarget(args);
const target = db.describeDatabaseTarget();

try {
  if (command === 'up') {
    console.log(`Migrating ${target}`);
    const { applied, alreadyApplied } = await migrate({ executor: db.pool, log: (line) => console.log(`  ${line}`) });
    console.log(
      applied.length === 0
        ? `Up to date (${alreadyApplied} migration(s) already applied)`
        : `Done: applied ${applied.length}, previously applied ${alreadyApplied}`,
    );
  } else {
    const { applied, pending } = await getStatus({ executor: db.pool });
    console.log(`Migration status for ${target}`);
    for (const row of applied) console.log(`  applied  ${row.filename}  (${row.appliedAt.toISOString()})`);
    for (const filename of pending) console.log(`  pending  ${filename}`);
    if (applied.length + pending.length === 0) console.log('  (no migrations found)');
  }
} catch (err) {
  console.error(`Migration error: ${err.message}`);
  process.exitCode = 1;
} finally {
  await db.closePool();
}
