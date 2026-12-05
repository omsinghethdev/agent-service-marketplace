// Buyer agent entry point. Reads ./.env, ./tasks.json and ./state.json
// (paths configurable) from the buyer-agent directory.
import { loadBriefs } from './briefs.js';
import { createBuyer, initialBuyerState } from './buyer.js';
import { loadBuyerConfig } from './config.js';
import { createBackendClient } from './lib/api.js';
import { loadDotEnv } from './lib/env.js';
import { createLogger } from './lib/log.js';
import { createStateStore } from './lib/state.js';

loadDotEnv();

let config;
let briefs;
try {
  config = loadBuyerConfig();
  briefs = loadBriefs(config.tasksFile);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const log = createLogger(config.agentName);
const stateStore = createStateStore(config.stateFile, initialBuyerState);
stateStore.load();

let buyer;
const client = createBackendClient({
  baseUrl: config.backendUrl,
  log,
  getApiKey: () => stateStore.get().apiKey,
  onUnauthorized: () => buyer.register(),
});
buyer = createBuyer({ config, client, stateStore, briefs, log });

log.info(`buyer starting with ${briefs.length} brief(s)`, { paymentProvider: config.paymentProvider, weights: config.weights, llm: config.llm.provider });
log.info('mock payment mode: settlements are simulated by the backend; no real value moves');

let timer = null;
let stopping = false;
let reported = false;
async function loop() {
  let status = 'working';
  try {
    status = await buyer.tick();
  } catch (err) {
    log.error('tick failed; retrying next interval', { error: err.message, code: err.code });
  }
  if (status === 'all_done' && !reported) {
    reported = true;
    const outcomes = Object.entries(stateStore.get().briefs).map(([id, r]) => `${id}=${r.outcome?.result}`);
    log.info(`all briefs finished: ${outcomes.join(', ')}`);
    if (config.exitWhenDone) return process.exit(0);
  }
  if (!stopping) timer = setTimeout(loop, config.pollIntervalMs);
}
loop();

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.info(`${signal} received, shutting down`);
  clearTimeout(timer);
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
