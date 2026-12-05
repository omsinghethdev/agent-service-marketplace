// Buyer agent loop (ARCHITECTURE.md §3.2). Briefs are handled one at a time,
// each through these phases, saved in the state file after every step:
//
//   new ──POST /tasks──► task_created ──(bidding_closed) score + POST /orders──► ordered
//   ordered ──(delivered) 402 → check → POST /payment → retrieve → verify → POST /verification──► done
//
// Safety rules:
// - the POST /tasks and POST /orders bodies are saved before sending, so a retry
//   repeats the same payload and the backend answers 200 (no duplicate task/order);
// - the payment reference is saved right after paying, and always sent before
//   asking for a new payment, so the buyer never pays twice;
// - the buyer pays only after the seller's gate answered 402 with terms that
//   match the order (amount, currency, order ID, recipient).
import { buildTaskBody, interpretBrief } from './briefs.js';
import { ApiError } from './lib/api.js';
import { checkRequirement, fetchDeliverable } from './payment.js';
import { chooseBid, scoreBids } from './scoring.js';
import { verifyDeliverable } from './verify.js';

const FINAL_ORDER = ['completed', 'verification_failed', 'failed', 'cancelled'];

export const initialBuyerState = () => ({ agentId: null, apiKey: null, backendUrl: null, briefs: {} });

export function createBuyer({ config, client, stateStore, briefs, log, now = () => Date.now(), fetchImpl = fetch }) {
  const state = () => stateStore.get();
  const me = () => state().agentId;
  const save = () => stateStore.save();

  async function register() {
    const res = await client.post('/agents', { name: config.agentName, role: 'buyer' }, { auth: false });
    // Unfinished briefs belonged to the old identity (for example before a database reset): start them again.
    const done = Object.fromEntries(Object.entries(state().briefs ?? {}).filter(([, r]) => r.phase === 'done'));
    stateStore.reset({ agentId: res.data.agent.id, apiKey: res.data.apiKey, backendUrl: config.backendUrl, briefs: done });
    log.info('registered', { agentId: me() });
  }

  async function ensureRegistered() {
    const s = state();
    if (s.agentId && s.apiKey && s.backendUrl === config.backendUrl) return;
    if (s.agentId) log.warn('state file belongs to another backend; registering again');
    await register();
  }

  // Logs a waiting message only when the status changes.
  function note(rec, status, message, fields) {
    if (rec.lastStatus === status) return;
    rec.lastStatus = status;
    save();
    log.info(message, fields);
  }

  function finish(brief, rec, outcome) {
    rec.phase = 'done';
    rec.outcome = { ...outcome, finishedAt: new Date(now()).toISOString() };
    save();
    // The report to the owner: one line per brief, also kept in the state file.
    log.info(`OUTCOME ${brief.id}: ${outcome.result}`, rec.outcome);
  }

  // --- phase: new ---------------------------------------------------------------
  async function createTask(brief, rec) {
    if (!rec.taskBody) {
      const { task, source } = await interpretBrief(brief, null);
      rec.taskBody = buildTaskBody(brief.id, task, now());
      rec.interpretation = source;
      save();
      log.info(`brief ${brief.id} interpreted (${source})`, { title: task.title, maxBudget: task.maxBudget });
    }
    try {
      const res = await client.post('/tasks', rec.taskBody);
      rec.taskId = res.data.id;
      rec.phase = 'task_created';
      save();
      log.info(`task ${res.status === 201 ? 'created' : 'already existed'} for ${brief.id}`, { taskId: rec.taskId, biddingDeadline: res.data.biddingDeadline });
    } catch (err) {
      if (err instanceof ApiError && err.status < 500 && err.code !== 'REAUTHENTICATED') return finish(brief, rec, { result: 'task_rejected', code: err.code, message: err.message });
      throw err;
    }
  }

  // --- phase: task_created ---------------------------------------------------------
  async function followTask(brief, rec) {
    const task = (await client.get(`/tasks/${rec.taskId}`)).data;
    if (task.status === 'open') return note(rec, 'open', `task ${task.id} open; waiting for bidding to close`, { bidCount: task.bidCount });
    if (task.status === 'expired' || task.status === 'cancelled') {
      return finish(brief, rec, { result: `task_${task.status}`, taskId: task.id, bidCount: task.bidCount });
    }
    if (task.status === 'awarded' && !rec.orderBody) {
      return finish(brief, rec, { result: 'awarded_elsewhere', taskId: task.id });
    }
    if (task.status === 'bidding_closed' || task.status === 'awarded') return award(brief, rec, task);
  }

  async function award(brief, rec, task) {
    if (!rec.orderBody) {
      const { data: bids } = await client.get(`/tasks/${task.id}/bids?limit=100`);
      const pending = bids.filter((b) => b.status === 'pending');
      if (pending.length === 0) return note(rec, 'no_bids', `task ${task.id} has no bids; it will expire at ${task.awardDeadline}`);
      const reputations = {};
      for (const sellerId of new Set(pending.map((b) => b.sellerId))) {
        reputations[sellerId] = (await client.get(`/agents/${sellerId}`)).data.reputation;
      }
      const scored = scoreBids(pending, reputations, config.weights);
      const { choice, source, rationale } = chooseBid(scored, null);
      log.info(`bids scored for task ${task.id}`, { scores: scored.map(({ bidId, sellerId, price, estDeliverySeconds, score }) => ({ bidId, sellerId, price, estDeliverySeconds, score })) });
      log.info(`selected bid ${choice.bidId} (${source})`, { rationale });
      rec.scores = scored;
      rec.orderBody = { bidId: choice.bidId, selectionRationale: rationale };
      save();
    }
    try {
      const res = await client.post('/orders', rec.orderBody);
      rec.orderId = res.data.id;
      rec.phase = 'ordered';
      save();
      log.info(`order ${res.status === 201 ? 'created' : 'already existed'}`, { orderId: rec.orderId, sellerId: res.data.sellerId, agreedPrice: res.data.agreedPrice });
    } catch (err) {
      if (err instanceof ApiError && err.status < 500 && err.code !== 'REAUTHENTICATED') return finish(brief, rec, { result: 'award_failed', taskId: task.id, code: err.code, message: err.message });
      throw err;
    }
  }

  // --- phase: ordered ----------------------------------------------------------------
  async function followOrder(brief, rec) {
    const order = (await client.get(`/orders/${rec.orderId}`)).data;
    if (order.status === 'created' || order.status === 'in_progress') {
      return note(rec, order.status, `order ${order.id} is ${order.status}; waiting for delivery`, { deliveryDueAt: order.deliveryDueAt });
    }
    if (order.status === 'delivered' || (order.status === 'paid' && !rec.verified)) return retrieveAndVerify(brief, rec, order);
    if (FINAL_ORDER.includes(order.status)) return finishFromOrder(brief, rec, order);
  }

  function finishFromOrder(brief, rec, order) {
    // The verification response's order has no transactions; fall back to the saved reference.
    const paymentReference = (order.transactions ?? []).find((t) => t.status === 'confirmed')?.paymentReference ?? rec.paymentReference;
    return finish(brief, rec, {
      result: order.status,
      taskId: order.taskId,
      orderId: order.id,
      sellerId: order.sellerId,
      agreedPrice: `${order.agreedPrice} ${order.currency}`,
      failureReason: order.failureReason ?? undefined,
      autoCompleted: order.autoCompleted || undefined,
      paymentReference,
      paymentNote: paymentReference ? 'mock settlement (simulated, no value moved)' : 'not paid',
      verification: rec.verification,
    });
  }

  async function retrieveAndVerify(brief, rec, order) {
    // A reference we saved earlier, or the order's confirmed settlement after a crash.
    rec.paymentReference ??= (order.transactions ?? []).find((t) => t.status === 'confirmed')?.paymentReference;
    let res;
    try {
      res = await fetchDeliverable(order.deliverableUrl, { reference: rec.paymentReference, timeoutMs: config.sellerTimeoutMs, fetchImpl });
    } catch (err) {
      return note(rec, 'seller_unreachable', `seller gate unreachable for order ${order.id}; not paying, will retry`, { error: err.message });
    }

    if (res.status === 402 && !rec.paymentReference && order.status === 'delivered') {
      let requirement = null;
      try {
        requirement = JSON.parse(res.body.toString('utf8'));
      } catch {
        // checked below
      }
      const problems = checkRequirement(requirement, order);
      if (problems.length) return note(rec, 'bad_requirement', `payment requirement rejected for order ${order.id}; not paying`, { problems });
      const paid = await client.post(`/orders/${order.id}/payment`, { provider: 'mock' });
      rec.paymentReference = paid.data.transaction.paymentReference;
      save();
      log.info(`paid order ${order.id} (mock settlement, simulated; no real value moved)`, {
        amount: `${paid.data.transaction.amount} ${paid.data.transaction.currency}`,
        paymentReference: rec.paymentReference,
      });
      res = await fetchDeliverable(order.deliverableUrl, { reference: rec.paymentReference, timeoutMs: config.sellerTimeoutMs, fetchImpl });
    }

    if (res.status !== 200) {
      return note(rec, `gate_${res.status}`, `seller gate answered ${res.status} for order ${order.id}; will retry`, { withReference: Boolean(rec.paymentReference) });
    }

    const task = (await client.get(`/tasks/${order.taskId}`)).data;
    const result = verifyDeliverable(res.body, order, task);
    rec.verification = { passed: result.passed, checks: result.checks, rating: result.rating, regions: result.regions };
    save();
    const comment = result.passed
      ? `Verified: hash matches, JSON valid, required fields present (${result.regions} regions).`
      : `Verification failed: ${Object.entries(result.checks).filter(([, ok]) => !ok).map(([name]) => name).join(', ')}.`;
    const verified = await client.post(`/orders/${order.id}/verification`, { passed: result.passed, checks: result.checks, rating: result.rating, comment });
    rec.verified = true;
    save();
    return finishFromOrder(brief, rec, verified.data.order);
  }

  // --- tick ----------------------------------------------------------------------------
  async function tick() {
    await ensureRegistered();
    const brief = briefs.find((b) => state().briefs[b.id]?.phase !== 'done');
    if (!brief) return 'all_done';
    const rec = (state().briefs[brief.id] ??= { phase: 'new' });
    if (rec.phase === 'new') await createTask(brief, rec);
    else if (rec.phase === 'task_created') await followTask(brief, rec);
    else if (rec.phase === 'ordered') await followOrder(brief, rec);
    return 'working';
  }

  return { tick, register };
}
