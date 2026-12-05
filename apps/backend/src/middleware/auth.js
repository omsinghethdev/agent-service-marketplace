import { env } from '../config/env.js';
import { AppError } from '../utils/AppError.js';
import { hashApiKey, isWellFormedApiKey, safeEqual } from '../utils/apiKeys.js';
import { findAgentByApiKeyHash, recordHeartbeat } from '../services/agents.service.js';

// Authentication (API_SPEC.md §1.2, ARCHITECTURE.md §8).
//
// `authenticate` resolves the caller from `Authorization: Bearer <token>`:
//   - no header                      → req.auth = null (public caller)
//   - token equal to ADMIN_TOKEN     → req.auth = { type: 'admin' }
//   - valid agent API key            → req.auth = { type: 'agent', agent }, heartbeat recorded
//   - anything else                  → 401 UNAUTHORIZED, even on public endpoints
// Suspended agents may read (GET/HEAD/OPTIONS) but get 403 AGENT_SUSPENDED on writes.

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const BEARER = /^Bearer\s+(\S+)\s*$/i;

function unauthorized(message = 'Invalid credentials') {
  return new AppError('UNAUTHORIZED', message);
}

// `adminToken` is passed explicitly (no default) so an unset token can never
// fall back to another value. Admin access is disabled when it is unset.
export function isAdminToken(token, adminToken) {
  return Boolean(adminToken) && safeEqual(token, adminToken);
}

export async function authenticate(req, _res, next) {
  req.auth = null;

  const header = req.get('authorization');
  if (header === undefined) return next();

  const match = BEARER.exec(header);
  if (!match) throw unauthorized('Authorization header must use the format "Bearer <token>"');
  const token = match[1];

  if (isAdminToken(token, env.ADMIN_TOKEN)) {
    req.auth = { type: 'admin' };
    return next();
  }

  if (!isWellFormedApiKey(token)) throw unauthorized();

  const hash = hashApiKey(token);
  const agent = await findAgentByApiKeyHash(hash);
  // The lookup is by hash; the constant-time check is defence in depth.
  if (!agent || !safeEqual(agent.api_key_hash, hash)) throw unauthorized();
  delete agent.api_key_hash;

  agent.last_seen_at = await recordHeartbeat(agent);

  if (agent.status === 'suspended' && !READ_METHODS.has(req.method)) {
    throw new AppError('AGENT_SUSPENDED', 'This agent is suspended and cannot perform write operations');
  }

  req.auth = { type: 'agent', agent };
  next();
}

// Must run after `authenticate`.
export function requireAgent(req, _res, next) {
  if (!req.auth) throw unauthorized('Authentication required');
  if (req.auth.type !== 'agent') throw new AppError('FORBIDDEN', 'This action requires agent credentials');
  next();
}

// Must run after `authenticate`. Any valid credentials: an agent or the admin token.
export function requireAuth(req, _res, next) {
  if (!req.auth) throw unauthorized('Authentication required');
  next();
}

// Must run after `requireAgent`. Buyers are `active` from registration;
// suspended buyers are already stopped by `authenticate` on writes.
export function requireBuyer(req, _res, next) {
  if (req.auth.agent.role !== 'buyer') throw new AppError('FORBIDDEN', 'Only buyers can perform this action');
  next();
}

// Must run after `requireAgent`. Sellers must be `active` (passed the
// capability test) to publish or manage services, and later to bid.
export function requireActiveSeller(req, _res, next) {
  const { agent } = req.auth;
  if (agent.role !== 'seller') throw new AppError('FORBIDDEN', 'Only sellers can perform this action');
  if (agent.status !== 'active') {
    throw new AppError('AGENT_NOT_ACTIVE', 'The seller must pass the capability test before performing this action');
  }
  next();
}

// Must run after `requireAgent` and `validate({ params })`.
export function requireSelfAgent(paramName) {
  return (req, _res, next) => {
    if (req.auth.agent.id !== req.validated.params[paramName]) {
      throw new AppError('FORBIDDEN', 'Agents may only modify their own profile');
    }
    next();
  };
}

export function isSelfOrAdmin(auth, agentId) {
  return auth?.type === 'admin' || (auth?.type === 'agent' && auth.agent.id === agentId);
}
