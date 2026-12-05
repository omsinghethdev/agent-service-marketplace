import { Router } from 'express';
import { healthRouter } from './health.routes.js';
import { agentsRouter } from './agents.routes.js';
import { servicesRouter } from './services.routes.js';
import { tasksRouter } from './tasks.routes.js';
import { ordersRouter } from './orders.routes.js';
import { transactionsRouter } from './transactions.routes.js';

// All routes under /api/v1. Register new resource routers here.
export const apiRouter = Router();

apiRouter.use('/health', healthRouter);
apiRouter.use('/agents', agentsRouter);
apiRouter.use('/services', servicesRouter);
apiRouter.use('/tasks', tasksRouter);
apiRouter.use('/orders', ordersRouter);
apiRouter.use('/transactions', transactionsRouter);
