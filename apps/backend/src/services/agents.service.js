import { query, withTransaction } from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { generateApiKey } from '../utils/apiKeys.js';
import { isUniqueViolation } from '../utils/dbErrors.js';
import { AGENT_SORT_FIELDS } from '../schemas/agents.schemas.js';
import { resolveSort } from '../schemas/common.js';
import { reputationStatsSql, toReputationBreakdown } from './reputation.service.js';

// PRD.md FR-6: an agent is "online" if seen within 30 s; last_seen_at is
// written at most once per 10 s (DATABASE_SCHEMA.md §3.1).
export const ONLINE_WINDOW_SECONDS = 30;
export const HEARTBEAT_MIN_INTERVAL_SECONDS = 10;

// Every column except api_key_hash, which only the auth lookup reads, plus the
// score of the seller's latest passed capability test and the reputation
// breakdown (DATABASE_SCHEMA.md §5). Decimals are cast to text so their
// formatting ("0.80") survives JSON.
const AGENT_COLUMNS = `a.id, a.name, a.role, a.status, a.status_reason, a.endpoint_url, a.hedera_account_id,
  a.ens_name, a.evm_address, a.identity_verified, a.identity_verified_at, a.api_key_prefix, a.last_seen_at,
  a.reputation_score, a.created_at, a.updated_at,
  (SELECT ct.score FROM capability_tests ct
    WHERE ct.agent_id = a.id AND ct.passed ORDER BY ct.graded_at DESC LIMIT 1) AS capability_test_score,
  CASE WHEN a.role = 'seller' THEN (
    SELECT json_build_object('completed', s.completed, 'verification_failed', s.verification_failed,
                             'seller_failed', s.seller_failed, 'ratings_count', s.ratings_count,
                             'completion_rate', s.completion_rate::text, 'on_time_rate', s.on_time_rate::text,
                             'average_rating', s.average_rating::text)
      FROM (${reputationStatsSql('a.id')}) s
  ) END AS reputation_stats`;

// API field → column for PATCH (API_SPEC.md §4).
const UPDATABLE_FIELDS = {
  name: 'name',
  endpointUrl: 'endpoint_url',
  hederaAccountId: 'hedera_account_id',
  ensName: 'ens_name',
  evmAddress: 'evm_address',
};
const IDENTITY_FIELDS = ['hederaAccountId', 'ensName', 'evmAddress'];

function duplicateEnsName() {
  return new AppError('DUPLICATE_RESOURCE', 'This ENS name is already registered to another agent', {
    field: 'ensName',
  });
}

// Capability-test score as shown in `reputation.capabilityTestScore` (no trailing zeros).
export function formatCapabilityTestScore(value) {
  return value === null || value === undefined ? null : String(Number(value));
}

// Maps a database row to the Agent resource (API_SPEC.md §2.1). Fields are
// listed explicitly so secrets can never leak. `includePrivate` adds the †
// fields (owner or admin only).
export function toAgentResource(row, { includePrivate = false } = {}) {
  const lastSeenAt = row.last_seen_at;
  const resource = {
    id: row.id,
    name: row.name,
    role: row.role,
    status: row.status,
    statusReason: row.status_reason,
    endpointUrl: row.endpoint_url,
    hederaAccountId: row.hedera_account_id,
    ensName: row.ens_name,
    evmAddress: row.evm_address,
    identityVerified: row.identity_verified,
    identityVerifiedAt: row.identity_verified_at,
    lastSeenAt,
    online: lastSeenAt !== null && Date.now() - lastSeenAt.getTime() < ONLINE_WINDOW_SECONDS * 1000,
    // score = cached agents.reputation_score; the breakdown is computed on read;
    // capabilityTestScore = latest passed capability test.
    reputation:
      row.role === 'seller'
        ? {
            score: row.reputation_score,
            ...toReputationBreakdown(row.reputation_stats),
            capabilityTestScore: formatCapabilityTestScore(row.capability_test_score),
          }
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (includePrivate) {
    resource.apiKeyPrefix = row.api_key_prefix;
  }
  return resource;
}

export async function registerAgent(input) {
  const { apiKey, hash, prefix } = generateApiKey();
  const status = input.role === 'buyer' ? 'active' : 'pending_test';

  try {
    const { rows } = await query(
      `INSERT INTO agents AS a (name, role, status, endpoint_url, hedera_account_id, ens_name, evm_address,
                                api_key_hash, api_key_prefix)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING ${AGENT_COLUMNS}`,
      [
        input.name,
        input.role,
        status,
        input.endpointUrl ?? null,
        input.hederaAccountId ?? null,
        input.ensName ?? null,
        input.evmAddress ?? null,
        hash,
        prefix,
      ],
    );
    return { agent: rows[0], apiKey };
  } catch (err) {
    if (isUniqueViolation(err, 'agents_ens_name_key')) throw duplicateEnsName();
    throw err;
  }
}

export async function getAgentById(agentId) {
  const { rows } = await query(`SELECT ${AGENT_COLUMNS} FROM agents a WHERE a.id = $1`, [agentId]);
  return rows[0] ?? null;
}

// Used only by the auth middleware; the only query that reads api_key_hash.
export async function findAgentByApiKeyHash(hash) {
  const { rows } = await query(`SELECT ${AGENT_COLUMNS}, a.api_key_hash FROM agents a WHERE a.api_key_hash = $1`, [
    hash,
  ]);
  return rows[0] ?? null;
}

// Heartbeat: writes last_seen_at only if it is older than the minimum
// interval. Does not touch updated_at (DATABASE_SCHEMA.md §1). Returns the
// current last_seen_at.
export async function recordHeartbeat(agent) {
  const { rows } = await query(
    `UPDATE agents SET last_seen_at = now()
      WHERE id = $1
        AND (last_seen_at IS NULL OR last_seen_at < now() - $2::int * interval '1 second')
      RETURNING last_seen_at`,
    [agent.id, HEARTBEAT_MIN_INTERVAL_SECONDS],
  );
  return rows[0]?.last_seen_at ?? agent.last_seen_at;
}

export async function listAgents({ role, status, serviceType, limit, offset, sort }) {
  const params = [role ?? null, status ?? null, serviceType ?? null];
  const where = `($1::text IS NULL OR a.role = $1)
    AND ($2::text IS NULL OR a.status = $2)
    AND ($3::text IS NULL OR EXISTS (
          SELECT 1 FROM services s WHERE s.seller_id = a.id AND s.service_type = $3 AND s.is_active))`;
  const { column, direction } = resolveSort(sort, AGENT_SORT_FIELDS);

  const [items, count] = await Promise.all([
    query(
      `SELECT ${AGENT_COLUMNS} FROM agents a WHERE ${where}
        ORDER BY ${column} ${direction} NULLS LAST, a.id ${direction}
        LIMIT $4 OFFSET $5`,
      [...params, limit, offset],
    ),
    query(`SELECT count(*)::int AS total FROM agents a WHERE ${where}`, params),
  ]);
  return { rows: items.rows, total: count.rows[0].total };
}

// PATCH /agents/:agentId (self only; checked by the caller).
export async function updateAgent(agentId, changes) {
  try {
    return await withTransaction(async (client) => {
      const { rows } = await client.query(`SELECT ${AGENT_COLUMNS} FROM agents a WHERE a.id = $1 FOR UPDATE`, [
        agentId,
      ]);
      const current = rows[0];
      if (!current) throw new AppError('NOT_FOUND', 'Agent not found');

      if (current.role === 'seller' && 'endpointUrl' in changes && !changes.endpointUrl) {
        throw new AppError('VALIDATION_ERROR', 'Request validation failed', {
          issues: [{ location: 'body', path: 'endpointUrl', message: 'is required for sellers', code: 'custom' }],
        });
      }

      const changed = Object.keys(changes).filter(
        (field) => (changes[field] ?? null) !== current[UPDATABLE_FIELDS[field]],
      );
      if (changed.length === 0) return current;

      if (changed.includes('hederaAccountId')) {
        const pending = await client.query(
          `SELECT 1 FROM transactions t JOIN orders o ON o.id = t.order_id
            WHERE t.status = 'pending' AND o.status = 'delivered' AND (t.payer_id = $1 OR t.payee_id = $1)
            LIMIT 1`,
          [agentId],
        );
        if (pending.rowCount > 0) {
          throw new AppError(
            'INVALID_STATE_TRANSITION',
            'hederaAccountId cannot change while a payment involving this agent is awaiting confirmation',
          );
        }
      }

      const sets = [];
      const params = [];
      for (const field of changed) {
        params.push(changes[field] ?? null);
        sets.push(`${UPDATABLE_FIELDS[field]} = $${params.length}`);
      }
      if (changed.some((field) => IDENTITY_FIELDS.includes(field))) {
        sets.push('identity_verified = false', 'identity_verified_at = NULL');
      }
      sets.push('updated_at = now()');
      params.push(agentId);

      const updated = await client.query(
        `UPDATE agents AS a SET ${sets.join(', ')} WHERE a.id = $${params.length} RETURNING ${AGENT_COLUMNS}`,
        params,
      );
      return updated.rows[0];
    });
  } catch (err) {
    if (isUniqueViolation(err, 'agents_ens_name_key')) throw duplicateEnsName();
    throw err;
  }
}
