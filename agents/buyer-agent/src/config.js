// Buyer configuration (ARCHITECTURE.md §10.2).
import { resolve } from 'node:path';
import { ConfigError, createReader, readLlmConfig } from './lib/env.js';

export function parseWeights(value) {
  const parts = value.split(',').map((p) => p.trim());
  if (parts.length !== 3 || parts.some((p) => !/^(0(\.\d{1,3})?|1(\.0{1,3})?)$/.test(p))) return null;
  const [price, quality, speed] = parts.map(Number);
  // Compare in thousandths so 0.4 + 0.4 + 0.2 is exactly 1.
  if (Math.round(price * 1000) + Math.round(quality * 1000) + Math.round(speed * 1000) !== 1000) return null;
  return { price, quality, speed };
}

export function loadBuyerConfig(env = process.env, cwd = process.cwd()) {
  const read = createReader(env);
  const weightsRaw = read.string('SCORING_WEIGHTS', { fallback: '0.4,0.4,0.2' });
  const config = {
    backendUrl: read.url('BACKEND_URL'),
    agentName: read.string('AGENT_NAME', { required: true, max: 100 }),
    stateFile: resolve(cwd, read.string('STATE_FILE', { fallback: './state.json', max: 500 })),
    paymentProvider: read.oneOf('PAYMENT_PROVIDER', ['mock'], {
      fallback: 'mock',
      message: 'must be "mock" (x402 is pending validation and not available yet)',
    }),
    pollIntervalMs: read.int('POLL_INTERVAL_MS', { fallback: 3000, min: 100, max: 60_000 }),
    tasksFile: resolve(cwd, read.string('TASKS_FILE', { fallback: './tasks.json', max: 500 })),
    weights: weightsRaw === undefined ? undefined : parseWeights(weightsRaw),
    llm: readLlmConfig(read),
    sellerTimeoutMs: read.int('SELLER_REQUEST_TIMEOUT_MS', { fallback: 10_000, min: 500, max: 120_000 }),
    exitWhenDone: read.bool('EXIT_WHEN_DONE'),
  };
  if (config.weights === null) read.problem('SCORING_WEIGHTS', 'must be three decimals "price,quality,speed" that add up to 1 (for example 0.4,0.4,0.2)');
  if (read.problems.length) throw new ConfigError(read.problems);
  return config;
}
