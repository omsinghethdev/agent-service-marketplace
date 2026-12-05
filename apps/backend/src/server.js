import http from 'node:http';
import { env } from './config/env.js';
import { createApp } from './app.js';
import { checkDatabaseConnection, closePool, describeDatabaseTarget } from './config/db.js';
import { startTimeSweep } from './services/timeSweep.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const server = http.createServer(createApp());
let stopTimeSweep = () => {};

server.on('error', (err) => {
  console.error(`Failed to start HTTP server: ${err.code ?? ''} ${err.message}`.trim());
  process.exit(1);
});

server.listen(env.PORT, () => {
  console.log(`Backend listening on http://localhost:${env.PORT} (${env.NODE_ENV})`);

  // Startup database check: logged only, so the health endpoint still works
  // while the database is unavailable.
  checkDatabaseConnection()
    .then(({ database }) => console.log(`Database reachable: ${database} (${describeDatabaseTarget()})`))
    .catch((err) =>
      console.warn(`Database check failed for ${describeDatabaseTarget()}: ${err.code ?? ''} ${err.message}`),
    );

  // Time-based transitions (ARCHITECTURE.md §9). Also applied on access.
  stopTimeSweep = startTimeSweep({ intervalSeconds: env.TIME_SWEEP_INTERVAL_SECONDS });
  console.log(`Time sweep running every ${env.TIME_SWEEP_INTERVAL_SECONDS} s`);
});

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) {
    console.log(`${signal} received again; shutdown already in progress`);
    return;
  }
  shuttingDown = true;
  console.log(`${signal} received, shutting down gracefully`);

  const forceExit = setTimeout(() => {
    console.error(`Shutdown did not finish within ${SHUTDOWN_TIMEOUT_MS} ms; forcing exit`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  stopTimeSweep();

  try {
    // Stop accepting new connections and wait for in-flight requests.
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeIdleConnections();
    });
    await closePool();
    console.log('Shutdown complete');
    process.exit(0);
  } catch (err) {
    console.error(`Error during shutdown: ${err.message}`);
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
