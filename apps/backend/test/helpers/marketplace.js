// Fixtures for task and bid tests. Import after ./testEnv.js.
import assert from 'node:assert/strict';
import { pool } from '../../src/config/db.js';

export const inSeconds = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();

export function validTask(overrides = {}) {
  return {
    serviceType: 'data_analysis',
    title: 'Analyze regional sales CSV',
    description: 'Compute per-region statistics and a short summary.',
    inputSpec: {
      sources: ['https://example.org/allowed-dataset.csv'],
      outputFormat: 'json',
      requiredFields: ['region', 'mean', 'median', 'summary'],
    },
    maxBudget: '10.00',
    currency: 'HBAR',
    biddingDeadline: inSeconds(600),
    awardDeadline: inSeconds(900),
    deliveryDeadline: inSeconds(3600),
    ...overrides,
  };
}

export function validBid(overrides = {}) {
  return { price: '7.50', currency: 'HBAR', estDeliverySeconds: 90, message: 'Can deliver JSON + summary.', ...overrides };
}

// Direct status change for fixtures (capability tests are covered elsewhere).
export const setAgentStatus = (agentId, status) =>
  pool.query('UPDATE agents SET status = $2, updated_at = now() WHERE id = $1', [agentId, status]);

// Moves a task's deadlines so that bidding has ended but the award window is still open.
export const endBidding = (taskId) =>
  pool.query(
    `UPDATE tasks SET bidding_deadline = now() - interval '1 second', award_deadline = now() + interval '10 minutes',
                      updated_at = now() WHERE id = $1`,
    [taskId],
  );

// Moves a task's deadlines so that both bidding and the award window have ended.
export const endAwardWindow = (taskId) =>
  pool.query(
    `UPDATE tasks SET bidding_deadline = now() - interval '2 hours', award_deadline = now() - interval '1 hour',
                      updated_at = now() WHERE id = $1`,
    [taskId],
  );

export const rawTaskStatus = async (taskId) =>
  (await pool.query('SELECT status FROM tasks WHERE id = $1', [taskId])).rows[0].status;

export function marketplace(client) {
  async function buyer() {
    return client.registerAgent('buyer');
  }

  async function activeSeller() {
    const seller = await client.registerAgent('seller');
    await setAgentStatus(seller.id, 'active');
    return seller;
  }

  async function createTask(owner, overrides = {}) {
    const res = await client.call('POST', '/tasks', { token: owner.apiKey, body: validTask(overrides) });
    assert.equal(res.status, 201, res.raw);
    return res.body.data;
  }

  async function bid(seller, taskId, overrides = {}) {
    const res = await client.call('POST', `/tasks/${taskId}/bids`, { token: seller.apiKey, body: validBid(overrides) });
    assert.equal(res.status, 201, res.raw);
    return res.body.data;
  }

  async function createService(seller, overrides = {}) {
    const res = await client.call('POST', '/services', {
      token: seller.apiKey,
      body: {
        serviceType: 'data_analysis',
        title: 'Regional statistics',
        basePrice: '5.00',
        currency: 'HBAR',
        estDeliverySeconds: 120,
        ...overrides,
      },
    });
    assert.equal(res.status, 201, res.raw);
    return res.body.data;
  }

  return { buyer, activeSeller, createTask, bid, createService };
}
