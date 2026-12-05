import { sendData, sendList } from '../utils/response.js';
import { toReviewResource, toTransactionResource } from '../services/transactions.service.js';
import {
  createOrder,
  deliverOrder,
  getOrderForCaller,
  listOrdersForCaller,
  payOrder,
  startOrder,
  toOrderResource,
  verifyOrder,
} from '../services/orders.service.js';

// POST /api/v1/orders — 201 when created, 200 on a safe retry.
export async function create(req, res) {
  const { order, created } = await createOrder(req.auth.agent.id, req.validated.body);
  sendData(res, toOrderResource(order), created ? 201 : 200);
}

// GET /api/v1/orders
export async function list(req, res) {
  const { limit, offset } = req.validated.query;
  const { rows, total } = await listOrdersForCaller(req.auth, req.validated.query);
  sendList(res, rows.map((row) => toOrderResource(row)), { limit, offset, total });
}

// GET /api/v1/orders/:orderId (with ◊ transactions and review)
export async function getById(req, res) {
  const { order, transactions, review } = await getOrderForCaller(req.auth, req.validated.params.orderId);
  sendData(res, toOrderResource(order, { transactions, review }));
}

// POST /api/v1/orders/:orderId/start
export async function start(req, res) {
  const order = await startOrder(req.auth.agent.id, req.validated.params.orderId);
  sendData(res, toOrderResource(order));
}

// POST /api/v1/orders/:orderId/delivery
export async function deliver(req, res) {
  const order = await deliverOrder(req.auth.agent, req.validated.params.orderId, req.validated.body);
  sendData(res, toOrderResource(order));
}

// POST /api/v1/orders/:orderId/payment — 201 when settled, 200 on a safe retry.
export async function pay(req, res) {
  const { order, transaction, created } = await payOrder(
    req.auth.agent.id,
    req.validated.params.orderId,
    req.validated.body,
  );
  sendData(res, { order: toOrderResource(order), transaction: toTransactionResource(transaction) }, created ? 201 : 200);
}

// POST /api/v1/orders/:orderId/verification
export async function verify(req, res) {
  const { order, review } = await verifyOrder(req.auth.agent.id, req.validated.params.orderId, req.validated.body);
  sendData(res, { order: toOrderResource(order), review: toReviewResource(review) });
}
