import { AppError } from '../utils/AppError.js';
import { sendData, sendList } from '../utils/response.js';
import { createTask, getTaskById, listTasks, toTaskResource } from '../services/tasks.service.js';

// POST /api/v1/tasks — 201 when created, 200 on a safe retry (clientReference).
export async function create(req, res) {
  const { task, created } = await createTask(req.auth.agent.id, req.validated.body);
  sendData(res, toTaskResource(task), created ? 201 : 200);
}

// GET /api/v1/tasks
export async function list(req, res) {
  const { limit, offset } = req.validated.query;
  const { rows, total } = await listTasks(req.validated.query);
  sendList(res, rows.map(toTaskResource), { limit, offset, total });
}

// GET /api/v1/tasks/:taskId
export async function getById(req, res) {
  const task = await getTaskById(req.validated.params.taskId);
  if (!task) throw new AppError('NOT_FOUND', 'Task not found');
  sendData(res, toTaskResource(task));
}
