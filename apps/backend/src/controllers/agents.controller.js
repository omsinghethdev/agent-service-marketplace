import { AppError } from '../utils/AppError.js';
import { sendData, sendList } from '../utils/response.js';
import { isSelfOrAdmin } from '../middleware/auth.js';
import {
  getAgentById,
  listAgents,
  registerAgent,
  toAgentResource,
  updateAgent,
} from '../services/agents.service.js';

// POST /api/v1/agents
export async function register(req, res) {
  const { agent, apiKey } = await registerAgent(req.validated.body);
  sendData(res, { agent: toAgentResource(agent, { includePrivate: true }), apiKey }, 201);
}

// GET /api/v1/agents
export async function list(req, res) {
  const { limit, offset } = req.validated.query;
  const { rows, total } = await listAgents(req.validated.query);
  const items = rows.map((row) => toAgentResource(row, { includePrivate: isSelfOrAdmin(req.auth, row.id) }));
  sendList(res, items, { limit, offset, total });
}

// GET /api/v1/agents/:agentId
export async function getById(req, res) {
  const { agentId } = req.validated.params;
  const agent = await getAgentById(agentId);
  if (!agent) throw new AppError('NOT_FOUND', 'Agent not found');
  sendData(res, toAgentResource(agent, { includePrivate: isSelfOrAdmin(req.auth, agentId) }));
}

// PATCH /api/v1/agents/:agentId (self only)
export async function update(req, res) {
  const agent = await updateAgent(req.validated.params.agentId, req.validated.body);
  sendData(res, toAgentResource(agent, { includePrivate: true }));
}
