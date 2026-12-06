import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'node:url';
import { env } from './config/env.js';
import { apiRouter } from './routes/index.js';
import { notFound } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';
import { createWriteRateLimit } from './middleware/rateLimit.js';

// Builds the Express application without starting a server, so tests can
// mount it on an ephemeral port.
export function createApp() {
  const app = express();

  app.disable('x-powered-by');

  // Browser origins must be on the CORS_ORIGIN allowlist. Requests without an
  // Origin header (agents, curl) are not affected by CORS.
  app.use(cors({ origin: env.CORS_ORIGIN }));
  // Behind a reverse proxy (Render), req.ip must come from X-Forwarded-For,
  // counting only the configured number of trusted hops. Only the rate limiter
  // reads req.ip; nothing reads req.protocol, req.hostname or req.secure.
  if (env.TRUST_PROXY > 0) app.set('trust proxy', env.TRUST_PROXY);

  // Per-IP write limits, checked before the body is parsed (API_SPEC.md §1.10).
  app.use('/api/v1', createWriteRateLimit({
    writesPerMinute: env.RATE_LIMIT_WRITES_PER_MINUTE,
    registrationsPerHour: env.RATE_LIMIT_REGISTRATIONS_PER_HOUR,
  }));
  app.use(express.json({ limit: '100kb' }));

  app.use('/api/v1', apiRouter);

  // The dashboard is a static vanilla HTML/CSS/JS app (ARCHITECTURE.md §3.4).
  const frontendPath = fileURLToPath(new URL('../../frontend', import.meta.url));
  app.use(express.static(frontendPath));

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
