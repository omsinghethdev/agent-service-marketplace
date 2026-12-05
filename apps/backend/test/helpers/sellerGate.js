// TEST-ONLY stand-in for a seller agent's payment gate (ARCHITECTURE.md §5.3,
// API_SPEC.md §12). The real gate is built with the seller agents; this one
// follows the documented rules so the backend's side of pay-on-retrieval can
// be tested end to end. Mock mode only.
import http from 'node:http';

export async function startSellerGate(baseUrl) {
  const deliverables = new Map(); // orderId -> content
  let sellerKey = null;

  async function backendOrder(orderId) {
    const res = await fetch(`${baseUrl}/api/v1/orders/${orderId}`, { headers: { authorization: `Bearer ${sellerKey}` } });
    return res.status === 200 ? (await res.json()).data : null;
  }

  // Mock verifyProof: the reference must be the order's confirmed transaction,
  // paid to this seller for the agreed amount.
  const validReference = (order, reference) =>
    Boolean(reference) &&
    order.transactions.some(
      (tx) =>
        tx.paymentReference === reference &&
        tx.status === 'confirmed' &&
        tx.payeeId === order.sellerId &&
        tx.amount === order.agreedPrice &&
        tx.currency === order.currency,
    );

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const match = /^\/deliverables\/([0-9a-f-]{36})$/.exec(req.url);
    if (req.method !== 'GET' || !match) return send(res, 404, { error: { code: 'NOT_FOUND' } });
    const order = await backendOrder(match[1]);
    if (!order || !deliverables.has(order.id)) return send(res, 404, { error: { code: 'NOT_FOUND' } });

    const reference = req.headers['x-payment-reference'];
    const content = deliverables.get(order.id);
    if (order.status === 'delivered') {
      if (validReference(order, reference)) return send(res, 200, content, { 'x-payment-reference': reference });
      return send(res, 402, {
        provider: 'mock',
        orderId: order.id,
        amount: order.agreedPrice,
        currency: order.currency,
        payTo: order.sellerId,
      });
    }
    if (['paid', 'completed', 'verification_failed'].includes(order.status)) {
      if (validReference(order, reference)) return send(res, 200, content, { 'x-payment-reference': reference });
      return send(res, 403, { error: { code: 'PAYMENT_REFERENCE_REQUIRED' } }); // never 402 once paid
    }
    return send(res, 409, { error: { code: 'ORDER_NOT_DELIVERABLE' } });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    setSellerKey: (key) => {
      sellerKey = key;
    },
    publish: (orderId, content) => deliverables.set(orderId, content),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}
