import { randomInt } from 'node:crypto';
import { withTransaction } from '../config/db.js';
import { env } from '../config/env.js';
import { AppError } from '../utils/AppError.js';
import { generateCapabilityTest } from './capabilityTestGenerator.js';
import { gradeSubmission } from './capabilityTestGrader.js';

// Capability tests (PRD.md FR-9–FR-12, API_SPEC.md §5).
// expected_result and the generator seed never leave this module.

const TEST_TOLERANCE = 0.01;
const RATE_WINDOW = "interval '1 hour'";

// Columns safe to return to the seller (no expected_result).
const PUBLIC_COLUMNS = `id, agent_id, service_type, status, challenge, tolerance, pass_threshold,
  score, passed, issued_at, graded_at`;

// NUMERIC → decimal string without trailing zeros ("0.0100" → "0.01").
const decimalString = (value) => (value === null ? null : String(Number(value)));

export function toCapabilityTestResource(row) {
  return {
    id: row.id,
    agentId: row.agent_id,
    serviceType: row.service_type,
    status: row.status,
    instructions: row.challenge.instructions,
    dataset: row.challenge.dataset,
    expectedOutputSchema: row.challenge.expectedOutputSchema,
    tolerance: decimalString(row.tolerance),
    passThreshold: decimalString(row.pass_threshold),
    score: decimalString(row.score),
    passed: row.passed,
    issuedAt: row.issued_at,
    gradedAt: row.graded_at,
  };
}

// Locks the agent row, so issuance and grading for one seller are serialised.
async function lockSeller(client, agentId) {
  const { rows } = await client.query('SELECT id, role, status FROM agents WHERE id = $1 FOR UPDATE', [agentId]);
  const agent = rows[0];
  if (!agent) throw new AppError('NOT_FOUND', 'Agent not found');
  if (agent.role !== 'seller') throw new AppError('FORBIDDEN', 'Only sellers take capability tests');
  return agent;
}

// Returns { test, created }. An open (issued) test is returned instead of a new one.
export async function issueCapabilityTest(agentId, serviceType) {
  return withTransaction(async (client) => {
    const agent = await lockSeller(client, agentId);
    if (agent.status !== 'pending_test') {
      throw new AppError('FORBIDDEN', `Capability tests are only for pending_test sellers (current status: ${agent.status})`);
    }

    const open = await client.query(
      `SELECT ${PUBLIC_COLUMNS} FROM capability_tests WHERE agent_id = $1 AND status = 'issued'`,
      [agentId],
    );
    if (open.rows[0]) return { test: open.rows[0], created: false };

    const window = await client.query(
      `SELECT count(*)::int AS issued,
              GREATEST(1, ceil(extract(epoch FROM min(issued_at) + ${RATE_WINDOW} - now())))::int AS retry_after
         FROM capability_tests
        WHERE agent_id = $1 AND issued_at > now() - ${RATE_WINDOW}`,
      [agentId],
    );
    const { issued, retry_after: retryAfterSeconds } = window.rows[0];
    if (issued >= env.CAPABILITY_TEST_MAX_PER_HOUR) {
      throw new AppError(
        'RATE_LIMITED',
        `At most ${env.CAPABILITY_TEST_MAX_PER_HOUR} capability tests per hour`,
        { retryAfterSeconds },
      );
    }

    const generated = generateCapabilityTest(randomInt(0, 2 ** 32));
    const challenge = {
      generatorVersion: generated.generatorVersion,
      seed: generated.seed,
      instructions: generated.instructions,
      dataset: generated.dataset,
      expectedOutputSchema: generated.expectedOutputSchema,
    };

    const { rows } = await client.query(
      `INSERT INTO capability_tests (agent_id, service_type, challenge, expected_result, tolerance, pass_threshold)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${PUBLIC_COLUMNS}`,
      [agentId, serviceType, challenge, generated.expected, TEST_TOLERANCE, env.CAPABILITY_TEST_PASS_THRESHOLD],
    );
    return { test: rows[0], created: true };
  });
}

// Grades one submission. Returns { test, agentStatus }.
export async function submitCapabilityTest(agentId, testId, result) {
  return withTransaction(async (client) => {
    const agent = await lockSeller(client, agentId);

    const { rows } = await client.query(
      `SELECT ${PUBLIC_COLUMNS}, expected_result FROM capability_tests WHERE id = $1 AND agent_id = $2 FOR UPDATE`,
      [testId, agentId],
    );
    const test = rows[0];
    // Another seller's test is reported as not found, so test IDs cannot be probed.
    if (!test) throw new AppError('NOT_FOUND', 'Capability test not found');
    if (test.status !== 'issued') {
      throw new AppError('CAPABILITY_TEST_ALREADY_GRADED', 'This capability test has already been graded');
    }

    const grade = gradeSubmission(test.expected_result, result, {
      tolerance: Number(test.tolerance),
      passThreshold: Number(test.pass_threshold),
    });

    const graded = await client.query(
      `UPDATE capability_tests
          SET submitted_result = $2, score = $3, passed = $4, status = 'graded', graded_at = now()
        WHERE id = $1 AND status = 'issued'
        RETURNING ${PUBLIC_COLUMNS}`,
      [testId, result, grade.score, grade.passed],
    );

    let agentStatus = agent.status;
    if (grade.passed && agent.status === 'pending_test') {
      await client.query(
        "UPDATE agents SET status = 'active', updated_at = now() WHERE id = $1 AND status = 'pending_test'",
        [agentId],
      );
      agentStatus = 'active';
    }

    return { test: graded.rows[0], agentStatus };
  });
}
