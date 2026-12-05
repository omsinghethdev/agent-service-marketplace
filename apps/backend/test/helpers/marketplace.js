// Fixtures for task and bid tests. Import after ./testEnv.js.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

// --- orders (Step 7) -----------------------------------------------------------

export const sha256 = (content) => `sha256:${createHash('sha256').update(content).digest('hex')}`;

// Moves order deadlines with SQL so tests never sleep. Every UPDATE sets updated_at.
export const setOrderTimes = (orderId, assignments) =>
  pool.query(`UPDATE orders SET ${assignments}, updated_at = now() WHERE id = $1`, [orderId]);

export const rawOrder = async (orderId) => (await pool.query('SELECT * FROM orders WHERE id = $1', [orderId])).rows[0];

// A task with one pending bid per seller, bidding closed, and the first bid accepted.
// Returns { buyer, sellers, task, bids, order }.
export async function awardedOrder(client, { sellers: sellerAgents, bid: bidOverrides = {}, rationale } = {}) {
  const m = marketplace(client);
  const buyer = await m.buyer();
  const sellers = sellerAgents ?? [await m.activeSeller(), await m.activeSeller()];
  const task = await m.createTask(buyer);
  const bids = [];
  for (const [i, seller] of sellers.entries()) {
    bids.push(await m.bid(seller, task.id, { price: `${7 + i}.50`, ...bidOverrides }));
  }
  await endBidding(task.id);
  const res = await client.call('POST', '/orders', {
    token: buyer.apiKey,
    body: { bidId: bids[0].id, ...(rationale !== undefined ? { selectionRationale: rationale } : {}) },
  });
  assert.equal(res.status, 201, res.raw);
  return { buyer, sellers, task, bids, order: res.body.data };
}

// Moves an awarded order to `delivered` through the API. Returns the delivered order.
export async function deliveredOrder(client, ctx, content = '{"ok":true}') {
  const seller = ctx.sellers[0];
  let res = await client.call('POST', `/orders/${ctx.order.id}/start`, { token: seller.apiKey });
  assert.equal(res.status, 200, res.raw);
  res = await client.call('POST', `/orders/${ctx.order.id}/delivery`, {
    token: seller.apiKey,
    body: { deliverableUrl: `${seller.endpointUrl}/deliverables/${ctx.order.id}`, deliverableHash: sha256(content) },
  });
  assert.equal(res.status, 200, res.raw);
  return res.body.data;
}
