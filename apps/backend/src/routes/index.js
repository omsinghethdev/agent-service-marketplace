import { Router } from 'express';
import { healthRouter } from './health.routes.js';
import { agentsRouter } from './agents.routes.js';

// All routes under /api/v1. Register new resource routers here.
export const apiRouter = Router();

apiRouter.use('/health', healthRouter);
apiRouter.use('/agents', agentsRouter);
