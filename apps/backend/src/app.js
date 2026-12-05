import express from 'express';
import cors from 'cors';
import { env } from './config/env.js';
import { apiRouter } from './routes/index.js';
import { notFound } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';

// Builds the Express application without starting a server, so tests can
// mount it on an ephemeral port.
export function createApp() {
  const app = express();

  app.disable('x-powered-by');

  // Browser origins must be on the CORS_ORIGIN allowlist. Requests without an
  // Origin header (agents, curl) are not affected by CORS.
  app.use(cors({ origin: env.CORS_ORIGIN }));
  app.use(express.json({ limit: '100kb' }));

  app.use('/api/v1', apiRouter);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
