import { sendData } from '../utils/response.js';
import {
  issueCapabilityTest,
  submitCapabilityTest,
  toCapabilityTestResource,
} from '../services/capabilityTests.service.js';

// POST /api/v1/agents/:agentId/capability-tests
export async function issue(req, res) {
  const { test, created } = await issueCapabilityTest(req.validated.params.agentId, req.validated.body.serviceType);
  sendData(res, toCapabilityTestResource(test), created ? 201 : 200);
}

// POST /api/v1/agents/:agentId/capability-tests/:testId/submissions
export async function submit(req, res) {
  const { agentId, testId } = req.validated.params;
  const { test, agentStatus } = await submitCapabilityTest(agentId, testId, req.validated.body.result);
  sendData(res, { test: toCapabilityTestResource(test), agentStatus });
}
