import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { authenticate, requireAgent, requireSelfAgent } from '../middleware/auth.js';
import { agentIdParams, listAgentsQuery, registerAgentBody, updateAgentBody } from '../schemas/agents.schemas.js';
import * as agents from '../controllers/agents.controller.js';
import { capabilityTestsRouter } from './capabilityTests.routes.js';

export const agentsRouter = Router();

// Credentials are optional on these routes but, if sent, must be valid.
agentsRouter.use(authenticate);

agentsRouter.post('/', validate({ body: registerAgentBody }), agents.register);
agentsRouter.get('/', validate({ query: listAgentsQuery }), agents.list);
agentsRouter.get('/:agentId', validate({ params: agentIdParams }), agents.getById);
agentsRouter.patch(
  '/:agentId',
  requireAgent,
  validate({ params: agentIdParams, body: updateAgentBody }),
  requireSelfAgent('agentId'),
  agents.update,
);

agentsRouter.use('/:agentId/capability-tests', capabilityTestsRouter);
