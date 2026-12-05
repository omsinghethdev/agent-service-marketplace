import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { authenticate, requireActiveSeller, requireAgent, requireAuth, requireBuyer } from '../middleware/auth.js';
import { createTaskBody, listTasksQuery, taskIdParams } from '../schemas/tasks.schemas.js';
import { createBidBody, listBidsQuery } from '../schemas/bids.schemas.js';
import * as tasks from '../controllers/tasks.controller.js';
import * as bids from '../controllers/bids.controller.js';

export const tasksRouter = Router();

// Credentials are optional on the public read routes but, if sent, must be valid.
tasksRouter.use(authenticate);

tasksRouter.post('/', requireAgent, requireBuyer, validate({ body: createTaskBody }), tasks.create);
tasksRouter.get('/', validate({ query: listTasksQuery }), tasks.list);
tasksRouter.get('/:taskId', validate({ params: taskIdParams }), tasks.getById);

tasksRouter.post(
  '/:taskId/bids',
  requireAgent,
  requireActiveSeller,
  validate({ params: taskIdParams, body: createBidBody }),
  bids.create,
);
tasksRouter.get('/:taskId/bids', requireAuth, validate({ params: taskIdParams, query: listBidsQuery }), bids.list);
