// Seller agent entry point. Run from a seller directory (agents/seller-agent-a
// or agents/seller-agent-b): it reads that directory's .env, state file and
// deliverables folder, so Seller A and Seller B stay fully independent.
import { loadSellerConfig } from './config.js';
import { createDeliverableStore } from './deliverables.js';
import { createGateServer } from './gate.js';
import { createBackendClient } from './lib/api.js';
import { ConfigError, loadDotEnv } from './lib/env.js';
import { createLogger } from './lib/log.js';
import { createStateStore } from './lib/state.js';
import { createSeller, initialSellerState } from './seller.js';

loadDotEnv();

let config;
try {
  config = loadSellerConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const log = createLogger(config.agentName);
const stateStore = createStateStore(config.stateFile, initialSellerState);
stateStore.load();

let seller;
const client = createBackendClient({
  baseUrl: config.backendUrl,
  log,
  getApiKey: () => stateStore.get().apiKey,
  onUnauthorized: () => seller.register(),
});
const store = createDeliverableStore(config.deliverablesDir);
seller = createSeller({ config, client, stateStore, store, log });

const server = createGateServer({ client, store, getAgentId: () => stateStore.get().agentId, log });
// GATE_HOST, or loopback by default for a loopback PUBLIC_URL (config.js).
// Undefined means all interfaces.
server.listen({ port: config.port, host: config.gateHost }, () => {
  log.info(`payment gate listening on port ${config.port} (host ${config.gateHost ?? 'all interfaces'}, public URL ${config.publicUrl})`, {
    paymentProvider: config.paymentProvider,
    minPrice: config.minPrice,
    priceFactor: config.priceFactor,
    baseDeliverySeconds: config.baseDeliverySeconds,
  });
  log.info('mock payment mode: settlements are simulated by the backend; no real value moves');
});

// Ticks never overlap: the next one is scheduled after the previous finishes.
let timer = null;
let stopping = false;
async function loop() {
  try {
    await seller.tick();
  } catch (err) {
    log.error('tick failed; retrying next interval', { error: err.message, code: err.code });
  }
  if (!stopping) timer = setTimeout(loop, config.pollIntervalMs);
}
loop();

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.info(`${signal} received, shutting down`);
  clearTimeout(timer);
  server.closeAllConnections();
  server.close(() => process.exit(0));
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
