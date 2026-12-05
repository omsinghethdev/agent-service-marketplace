// Import this FIRST in every test file (before any src/ module).
// It points DATABASE_URL at the test database so tests can never touch the
// development database. dotenv does not override variables that are already
// set, so src/config/env.js keeps these values.
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) {
  throw new Error('TEST_DATABASE_URL is not set. Add it to apps/backend/.env (see .env.example).');
}

const databaseName = decodeURIComponent(new URL(testUrl).pathname.slice(1));
if (!databaseName.endsWith('_test')) {
  throw new Error('Refusing to run tests: TEST_DATABASE_URL must point to a database whose name ends with "_test".');
}

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = testUrl;

// Fixed admin token for tests, independent of any local ADMIN_TOKEN.
export const TEST_ADMIN_TOKEN = 'test-admin-token-0123456789abcdef0123456789';
process.env.ADMIN_TOKEN = TEST_ADMIN_TOKEN;
