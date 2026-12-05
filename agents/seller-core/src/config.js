// Seller configuration (ARCHITECTURE.md §10.3). Seller A and Seller B run the
// same code; their strategy comes only from these variables.
import { resolve } from 'node:path';
import { ConfigError, createReader, readLlmConfig } from './lib/env.js';
import { isMoney } from './lib/money.js';

// Service types this code can actually execute. The P0 demo needs only
// data_analysis (PRD.md §6), which is also the only capability-test type.
export const EXECUTABLE_SERVICE_TYPES = ['data_analysis'];

export function loadSellerConfig(env = process.env, cwd = process.cwd()) {
  const read = createReader(env);

  const config = {
    backendUrl: read.url('BACKEND_URL'),
    agentName: read.string('AGENT_NAME', { required: true, max: 100 }),
    stateFile: resolve(cwd, read.string('STATE_FILE', { fallback: './state.json', max: 500 })),
    paymentProvider: read.oneOf('PAYMENT_PROVIDER', ['mock'], {
      fallback: 'mock',
      message: 'must be "mock" (x402 is pending validation and not available yet)',
    }),
    pollIntervalMs: read.int('POLL_INTERVAL_MS', { fallback: 3000, min: 100, max: 60_000 }),
    port: read.int('PORT', { fallback: undefined, min: 1, max: 65535 }),
    publicUrl: read.url('PUBLIC_URL'),
    serviceTypes: [],
    minPrice: read.string('MIN_PRICE', { required: true, max: 30 }),
    priceFactor: read.matches('PRICE_FACTOR', /^(0(\.\d{1,3})?|1(\.0{1,3})?)$/, {
      message: 'must be a decimal between 0 and 1 with at most 3 decimals (for example 0.85)',
    }),
    baseDeliverySeconds: read.int('BASE_DELIVERY_SECONDS', { fallback: undefined, min: 1, max: 86_400 }),
    currency: read.matches('CURRENCY', /^[A-Z0-9]{2,10}$/, { fallback: 'HBAR', message: 'must be 2–10 upper-case letters or digits' }),
    deliverablesDir: resolve(cwd, read.string('DELIVERABLES_DIR', { fallback: './deliverables', max: 500 })),
    llm: readLlmConfig(read),
    capabilityTestFailFirst: read.bool('CAPABILITY_TEST_FAIL_FIRST'),
    simulateNoDelivery: read.bool('SIMULATE_NO_DELIVERY'),
  };

  if (config.port === undefined) read.problem('PORT', 'is required');
  if (config.baseDeliverySeconds === undefined) read.problem('BASE_DELIVERY_SECONDS', 'is required');
  if (config.minPrice !== undefined && (!isMoney(config.minPrice) || !/[1-9]/.test(config.minPrice))) {
    read.problem('MIN_PRICE', 'must be a positive decimal string with at most 8 decimals (for example 5.00)');
  }
  if (config.priceFactor !== undefined && !/[1-9]/.test(config.priceFactor)) read.problem('PRICE_FACTOR', 'must be greater than 0');

  const types = (read.string('SERVICE_TYPES', { fallback: 'data_analysis' }) ?? '')
    .split(',').map((t) => t.trim()).filter(Boolean);
  const unsupported = types.filter((t) => !EXECUTABLE_SERVICE_TYPES.includes(t));
  if (types.length === 0) read.problem('SERVICE_TYPES', 'must list at least one service type');
  if (unsupported.length) read.problem('SERVICE_TYPES', `contains types this agent cannot execute (supported: ${EXECUTABLE_SERVICE_TYPES.join(', ')})`);
  config.serviceTypes = [...new Set(types)];

  if (read.problems.length) throw new ConfigError(read.problems);
  return config;
}
