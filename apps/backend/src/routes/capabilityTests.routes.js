import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { requireAgent, requireSelfAgent } from '../middleware/auth.js';
import {
  capabilityTestParams,
  issueTestBody,
  submissionBody,
  submissionParams,
} from '../schemas/capabilityTests.schemas.js';
import * as capabilityTests from '../controllers/capabilityTests.controller.js';

// Mounted at /api/v1/agents/:agentId/capability-tests (after `authenticate`).
export const capabilityTestsRouter = Router({ mergeParams: true });

capabilityTestsRouter.post(
  '/',
  requireAgent,
  validate({ params: capabilityTestParams, body: issueTestBody }),
  requireSelfAgent('agentId'),
  capabilityTests.issue,
);

capabilityTestsRouter.post(
  '/:testId/submissions',
  requireAgent,
  validate({ params: submissionParams, body: submissionBody }),
  requireSelfAgent('agentId'),
  capabilityTests.submit,
);
