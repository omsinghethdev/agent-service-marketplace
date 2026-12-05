import { sendData, sendList } from '../utils/response.js';
import {
  getTransactionForCaller,
  listTransactionsForCaller,
  toTransactionResource,
} from '../services/transactions.service.js';

// GET /api/v1/transactions
export async function list(req, res) {
  const { limit, offset } = req.validated.query;
  const { rows, total } = await listTransactionsForCaller(req.auth, req.validated.query);
  sendList(res, rows.map(toTransactionResource), { limit, offset, total });
}

// GET /api/v1/transactions/:transactionId
export async function getById(req, res) {
  const transaction = await getTransactionForCaller(req.auth, req.validated.params.transactionId);
  sendData(res, toTransactionResource(transaction));
}
