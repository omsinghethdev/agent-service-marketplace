import dotenv from 'dotenv';

// Chooses the database for a CLI script. With --test, DATABASE_URL is switched
// to TEST_DATABASE_URL (which must name a *_test database) before the app's
// config is loaded. Returns the shared db module and validated env.
export async function prepareTarget(args) {
  if (args.includes('--test')) {
    dotenv.config({ quiet: true });
    const testUrl = process.env.TEST_DATABASE_URL;
    if (!testUrl) {
      throw new Error('TEST_DATABASE_URL is not set (see apps/backend/.env.example)');
    }
    if (!decodeURIComponent(new URL(testUrl).pathname.slice(1)).endsWith('_test')) {
      throw new Error('TEST_DATABASE_URL must point to a database whose name ends with "_test"');
    }
    process.env.DATABASE_URL = testUrl;
    process.env.NODE_ENV = 'test';
  }

  const db = await import('../../src/config/db.js');
  const { env } = await import('../../src/config/env.js');
  return { ...db, env };
}
