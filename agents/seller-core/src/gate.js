// The seller's payment gate (ARCHITECTURE.md §5.3, API_SPEC.md §12), mock mode.
//
//   GET /health                 -> 200 { status, agentId }
//   GET /deliverables/:orderId  -> 402 / 200 / 403 / 409 / 404 as below
//
// | Order status (from the backend)       | Request                    | Response                         |
// | delivered, no confirmed settlement    | no / wrong proof           | 402 + requirement                |
// | delivered or later, settled           | X-Payment-Reference valid  | 200 deliverable                  |
// | paid / completed / verification_failed| missing or wrong reference | 403 PAYMENT_REFERENCE_REQUIRED   |
// | any other status                      | any                        | 409 ORDER_NOT_DELIVERABLE        |
//
// The gate never charges anybody: in mock mode the buyer settles through the
// backend, and the gate only checks the settlement (verifyProof) on the
// order's transactions. A 402 is issued only while the order is delivered and
// unpaid, so a retry can never lead to a second payment.
import http from 'node:http';
import { ApiError } from './lib/api.js';

const ROUTE = /^\/deliverables\/([0-9a-fA-F-]{36})$/;
const SETTLED = ['paid', 'completed', 'verification_failed'];

// Mock PaymentProvider, seller side (ARCHITECTURE.md §5.1–5.2).
export const mockProvider = {
  createRequirement: (order) => ({
    provider: 'mock',
    orderId: order.id,
    amount: order.agreedPrice,
    currency: order.currency,
    payTo: order.sellerId,
  }),
  verifyProof(order, reference) {
    const tx = reference
      ? (order.transactions ?? []).find((t) => t.paymentReference === reference)
      : undefined;
    const valid = Boolean(
      tx && tx.status === 'confirmed' && tx.provider === 'mock' && tx.payeeId === order.sellerId &&
        tx.amount === order.agreedPrice && tx.currency === order.currency,
    );
    return { valid, paymentReference: valid ? reference : null };
  },
};

// Decides the response for one request; pure, so it is easy to test.
export function gateDecision(order, reference, { sellerId, hasDeliverable }) {
  if (!order || order.sellerId !== sellerId || !hasDeliverable) return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Unknown deliverable' } } };
  const proof = mockProvider.verifyProof(order, reference);
  if (order.status === 'delivered' || SETTLED.includes(order.status)) {
    if (proof.valid) return { status: 200, deliver: true, reference: proof.paymentReference };
    if (order.status === 'delivered') return { status: 402, body: mockProvider.createRequirement(order) };
    return { status: 403, body: { error: { code: 'PAYMENT_REFERENCE_REQUIRED', message: 'This order is paid; send its X-Payment-Reference' } } };
  }
  return { status: 409, body: { error: { code: 'ORDER_NOT_DELIVERABLE', message: `Order is ${order.status}` } } };
}

export function createGateServer({ client, store, getAgentId, log }) {
  const send = (res, status, body, headers = {}) => {
    const payload = Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(payload);
  };

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://gate');
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { status: 'ok', agentId: getAgentId() ?? null });
      const match = ROUTE.exec(url.pathname);
      if (req.method !== 'GET' || !match) return send(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });

      const orderId = match[1].toLowerCase();
      let order = null;
      try {
        order = (await client.get(`/orders/${orderId}`)).data;
      } catch (err) {
        if (!(err instanceof ApiError) || ![403, 404].includes(err.status)) throw err;
      }
      const reference = req.headers['x-payment-reference'];
      const decision = gateDecision(order, reference, { sellerId: getAgentId(), hasDeliverable: store.has(orderId) });
      log.info(`gate ${decision.status} for order ${orderId}`, { orderStatus: order?.status ?? null, withReference: Boolean(reference) });
      if (decision.deliver) return send(res, 200, store.read(orderId), { 'x-payment-reference': decision.reference });
      return send(res, decision.status, decision.body);
    } catch (err) {
      // Backend unreachable or unexpected error: never 402 (we could not check the order).
      log.error('gate error', { error: err.message });
      return send(res, 503, { error: { code: 'SERVICE_UNAVAILABLE', message: 'Cannot check the order right now; retry later' } });
    }
  });
}
