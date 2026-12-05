// Buyer side of pay-on-retrieval (PRD.md D20, ARCHITECTURE.md §4, §5).
// Retrieval goes straight to the seller's gate (the only agent-to-agent call).
export const MAX_DELIVERABLE_BYTES = 5 * 1024 * 1024;

// Checks the 402 requirement before paying: provider, order ID, amount,
// currency and recipient must match the order. Returns a list of problems.
export function checkRequirement(requirement, order) {
  const problems = [];
  if (!requirement || typeof requirement !== 'object') return ['402 body is not a payment requirement'];
  if (requirement.provider !== 'mock') problems.push(`provider ${requirement.provider} is not the configured provider (mock)`);
  if (requirement.orderId !== order.id) problems.push('orderId does not match the order');
  if (requirement.amount !== order.agreedPrice) problems.push(`amount ${requirement.amount} is not the agreed price ${order.agreedPrice}`);
  if (requirement.currency !== order.currency) problems.push(`currency ${requirement.currency} is not ${order.currency}`);
  if (requirement.payTo !== order.sellerId) problems.push('payTo is not the order seller');
  return problems;
}

// GET deliverableUrl, optionally with X-Payment-Reference.
// Returns { status, body: Buffer } or throws on network errors / oversize bodies.
export async function fetchDeliverable(url, { reference, timeoutMs, fetchImpl = fetch }) {
  const res = await fetchImpl(url, {
    headers: reference ? { 'x-payment-reference': reference } : {},
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > MAX_DELIVERABLE_BYTES) throw new Error('deliverable is larger than 5 MB');
  return { status: res.status, body };
}
