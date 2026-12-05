// Seller agent loop (ARCHITECTURE.md §3.3). One tick:
//   1. make sure we are registered (state file, or POST /agents);
//   2. pass the capability test if we are pending_test;
//   3. publish one service per SERVICE_TYPES entry (once);
//   4. bid on open tasks that pass the rule-based checks (once per task);
//   5. start, execute and deliver the orders we won (once per order).
// Every step is idempotent: the local state file records what was done, and
// the backend's safe-retry rules make a repeated request return 200.
import { computeStats, parseDataset } from './analysis.js';
import { ApiError } from './lib/api.js';
import { buildDeliverable } from './report.js';
import { sha256 } from './deliverables.js';
import { evaluateTask } from './strategy.js';

export const initialSellerState = () => ({
  agentId: null,
  apiKey: null,
  backendUrl: null,
  failedFirstDone: false, // CAPABILITY_TEST_FAIL_FIRST already used
  capabilityRetryAt: null,
  services: {}, // serviceType -> serviceId
  tasks: {}, // taskId -> { decision: 'bid' | 'skip', bidId?, reason? }
  orders: {}, // orderId -> { status, deliverableHash?, note? }
});

// A deliberately wrong answer (demo flag CAPABILITY_TEST_FAIL_FIRST, PRD.md §13 criterion 3).
export function corruptAnswer(answer) {
  return Object.fromEntries(Object.entries(answer).map(([region, s]) => [region, { ...s, mean: s.mean + 1000, median: s.median + 1000 }]));
}

export function createSeller({ config, client, stateStore, store, log, now = () => Date.now() }) {
  const state = () => stateStore.get();
  const me = () => state().agentId;
  let active = false;

  async function register() {
    const res = await client.post(
      '/agents',
      { name: config.agentName, role: 'seller', endpointUrl: config.publicUrl },
      { auth: false },
    );
    // A new identity starts from scratch: earlier bids and orders belonged to the old one.
    stateStore.reset({ agentId: res.data.agent.id, apiKey: res.data.apiKey, backendUrl: config.backendUrl });
    active = false;
    log.info('registered', { agentId: me(), status: res.data.agent.status });
  }

  async function ensureRegistered() {
    const s = state();
    if (s.agentId && s.apiKey && s.backendUrl === config.backendUrl) return;
    if (s.agentId) log.warn('state file belongs to another backend; registering again');
    await register();
  }

  async function ensureActive() {
    if (active) return true;
    const agent = (await client.get(`/agents/${me()}`)).data;
    if (agent.status === 'active') {
      active = true;
      log.info('seller is active');
      return true;
    }
    if (agent.status !== 'pending_test') {
      log.warn(`seller is ${agent.status}; waiting`);
      return false;
    }
    if (state().capabilityRetryAt && now() < state().capabilityRetryAt) return false;
    return takeCapabilityTest();
  }

  async function takeCapabilityTest() {
    let test;
    try {
      test = (await client.post(`/agents/${me()}/capability-tests`, { serviceType: 'data_analysis' })).data;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'RATE_LIMITED') {
        state().capabilityRetryAt = now() + (err.details?.retryAfterSeconds ?? 60) * 1000;
        stateStore.save();
        log.warn('capability test rate limit reached; retrying later', { retryAfterSeconds: err.details?.retryAfterSeconds });
        return false;
      }
      throw err;
    }
    let answer = computeStats(parseDataset(test.dataset.content));
    if (config.capabilityTestFailFirst && !state().failedFirstDone) {
      answer = corruptAnswer(answer);
      state().failedFirstDone = true; // saved before submitting, so it happens only once
      stateStore.save();
      log.warn('demo flag CAPABILITY_TEST_FAIL_FIRST: submitting a deliberately wrong answer');
    }
    const result = (await client.post(`/agents/${me()}/capability-tests/${test.id}/submissions`, { result: answer })).data;
    log.info(`capability test ${result.test.passed ? 'passed' : 'failed'}`, { score: result.test.score, agentStatus: result.agentStatus });
    active = result.agentStatus === 'active';
    return active;
  }

  async function ensureServices() {
    for (const serviceType of config.serviceTypes) {
      if (state().services[serviceType]) continue;
      const existing = await client.get(`/services?sellerId=${me()}&serviceType=${serviceType}&limit=100`);
      let service = existing.data.find((svc) => svc.currency === config.currency);
      if (!service) {
        service = (await client.post('/services', {
          serviceType,
          title: `${config.agentName}: regional statistics`,
          description: 'Per-region count, mean, median, min and max of a "region,value" CSV, with a short summary. JSON output.',
          basePrice: config.minPrice,
          currency: config.currency,
          estDeliverySeconds: config.baseDeliverySeconds,
        })).data;
        log.info('service published', { serviceId: service.id, serviceType, basePrice: service.basePrice });
      }
      state().services[serviceType] = service.id;
      stateStore.save();
    }
  }

  async function bidOnOpenTasks() {
    for (const serviceType of config.serviceTypes) {
      const { data: tasks } = await client.get(`/tasks?status=open&serviceType=${serviceType}&limit=100`);
      for (const task of tasks) {
        if (state().tasks[task.id] || task.buyerId === me()) continue;
        const decision = evaluateTask(task, config, now());
        if (!decision.bid) {
          state().tasks[task.id] = { decision: 'skip', reason: decision.reason };
          stateStore.save();
          log.info(`skipping task ${task.id}`, { reason: decision.reason });
          continue;
        }
        await submitBid(task, decision, serviceType);
      }
    }
  }

  async function submitBid(task, decision, serviceType) {
    const body = {
      serviceId: state().services[serviceType],
      price: decision.price,
      currency: task.currency,
      estDeliverySeconds: decision.estDeliverySeconds,
      message: `${config.agentName}: JSON statistics per region with summary, ETA ${decision.estDeliverySeconds} s.`,
    };
    try {
      const res = await client.post(`/tasks/${task.id}/bids`, body);
      state().tasks[task.id] = { decision: 'bid', bidId: res.data.id, price: body.price };
      log.info(`bid ${res.status === 201 ? 'submitted' : 'already recorded'} on task ${task.id}`, { bidId: res.data.id, price: body.price });
    } catch (err) {
      if (!(err instanceof ApiError) || err.status >= 500) throw err;
      // Refused bids are final for this task (closed, over budget, duplicate...).
      state().tasks[task.id] = { decision: 'refused', reason: err.code };
      log.warn(`bid on task ${task.id} refused`, { code: err.code, message: err.message });
      if (err.code === 'AGENT_NOT_ACTIVE') active = false;
    }
    stateStore.save();
  }

  async function processOrders() {
    for (const status of ['created', 'in_progress']) {
      const { data: orders } = await client.get(`/orders?sellerId=${me()}&status=${status}&limit=100&sort=createdAt`);
      for (const order of orders) {
        try {
          await executeOrder(order);
        } catch (err) {
          log.error(`order ${order.id} failed in this tick; will retry`, { error: err.message, code: err.code });
        }
      }
    }
  }

  async function executeOrder(order) {
    const record = state().orders[order.id] ?? {};
    if (config.simulateNoDelivery) {
      if (!record.note) {
        state().orders[order.id] = { status: order.status, note: 'SIMULATE_NO_DELIVERY' };
        stateStore.save();
        log.warn(`demo flag SIMULATE_NO_DELIVERY: not executing order ${order.id}`);
      }
      return;
    }
    if (now() >= Date.parse(order.deliveryGraceUntil)) {
      log.warn(`order ${order.id} is past its delivery grace period; skipping`);
      return;
    }

    let current = order;
    if (current.status === 'created') {
      current = (await client.post(`/orders/${order.id}/start`)).data;
      log.info(`order ${order.id} started`, { status: current.status });
    }

    const task = (await client.get(`/tasks/${order.taskId}`)).data;
    const content = store.getOrCreate(order.id, () => buildDeliverable({ order, task, sellerId: me() }));
    const deliverableHash = sha256(content);
    const delivered = (await client.post(`/orders/${order.id}/delivery`, {
      deliverableUrl: `${config.publicUrl}/deliverables/${order.id}`,
      deliverableHash,
    })).data;
    state().orders[order.id] = { status: delivered.status, deliverableHash };
    stateStore.save();
    log.info(`order ${order.id} delivered`, { deliverableHash, deliveredLate: delivered.deliveredLate });
  }

  async function tick() {
    try {
      await ensureRegistered();
      if (!(await ensureActive())) return;
      await ensureServices();
      await bidOnOpenTasks();
      await processOrders();
    } catch (err) {
      // Never stay "active" if the backend says otherwise (for example a new identity).
      if (err instanceof ApiError && err.code === 'AGENT_NOT_ACTIVE') active = false;
      throw err;
    }
  }

  return { tick, register, isActive: () => active };
}
