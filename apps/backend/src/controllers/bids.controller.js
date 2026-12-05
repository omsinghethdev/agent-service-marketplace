import { sendData, sendList } from '../utils/response.js';
import { listBidsForTask, submitBid, toBidResource } from '../services/bids.service.js';

// POST /api/v1/tasks/:taskId/bids — 201 when created, 200 on a safe retry.
export async function create(req, res) {
  const { bid, created } = await submitBid(req.auth.agent.id, req.validated.params.taskId, req.validated.body);
  sendData(res, toBidResource(bid), created ? 201 : 200);
}

// GET /api/v1/tasks/:taskId/bids
export async function list(req, res) {
  const { limit, offset } = req.validated.query;
  const { rows, total, includeSeller } = await listBidsForTask(req.auth, req.validated.params.taskId, req.validated.query);
  sendList(res, rows.map((row) => toBidResource(row, { includeSeller })), { limit, offset, total });
}
