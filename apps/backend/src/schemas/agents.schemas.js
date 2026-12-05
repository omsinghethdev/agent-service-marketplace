import { z } from 'zod';
import { AGENT_STATUSES, ROLES, SERVICE_TYPES, listQuery, uuidParam } from './common.js';

// Request schemas for /api/v1/agents (API_SPEC.md §4). Unknown body fields are
// rejected so typos and attempts to set role/status/keys fail loudly.

function isHttpUrl(value) {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

const name = z.string().trim().min(1).max(100);
const endpointUrl = z.string().trim().max(2048).refine(isHttpUrl, 'must be an http(s) URL');
const hederaAccountId = z
  .string()
  .trim()
  .max(30)
  .regex(/^\d+\.\d+\.\d+$/, 'must be a Hedera account ID such as 0.0.123456');
const ensName = z
  .string()
  .trim()
  .toLowerCase()
  .max(255)
  .regex(/^(?:[a-z0-9-]+\.)+eth$/, 'must be an ENS name ending in .eth, such as seller-a.example.eth');
const evmAddress = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^0x[0-9a-f]{40}$/, 'must be a 0x-prefixed 20-byte hex address');

export const agentIdParams = z.object({ agentId: uuidParam });

export const registerAgentBody = z
  .strictObject({
    name,
    role: z.enum(ROLES),
    endpointUrl: endpointUrl.nullish(),
    hederaAccountId: hederaAccountId.nullish(),
    ensName: ensName.nullish(),
    evmAddress: evmAddress.nullish(),
  })
  .superRefine((body, ctx) => {
    if (body.role === 'seller' && !body.endpointUrl) {
      ctx.addIssue({ code: 'custom', path: ['endpointUrl'], message: 'is required for sellers' });
    }
  });

// PATCH: every field optional; null clears an optional field. At least one field is required.
export const updateAgentBody = z
  .strictObject({
    name: name.optional(),
    endpointUrl: endpointUrl.nullable().optional(),
    hederaAccountId: hederaAccountId.nullable().optional(),
    ensName: ensName.nullable().optional(),
    evmAddress: evmAddress.nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, 'at least one updatable field is required');

export const AGENT_SORT_FIELDS = {
  createdAt: 'a.created_at',
  lastSeenAt: 'a.last_seen_at',
  reputationScore: 'a.reputation_score',
};

export const listAgentsQuery = listQuery(
  {
    role: z.enum(ROLES).optional(),
    status: z.enum(AGENT_STATUSES).optional(),
    serviceType: z.enum(SERVICE_TYPES).optional(),
  },
  AGENT_SORT_FIELDS,
);
