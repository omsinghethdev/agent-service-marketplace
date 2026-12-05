import { AppError } from '../utils/AppError.js';
import { sendData, sendList } from '../utils/response.js';
import {
  createService,
  getServiceById,
  listServices,
  toServiceResource,
  updateService,
} from '../services/services.service.js';

// POST /api/v1/services
export async function create(req, res) {
  const service = await createService(req.auth.agent.id, req.validated.body);
  sendData(res, toServiceResource(service), 201);
}

// GET /api/v1/services
export async function list(req, res) {
  const { limit, offset } = req.validated.query;
  const { rows, total } = await listServices(req.validated.query);
  sendList(res, rows.map(toServiceResource), { limit, offset, total });
}

// GET /api/v1/services/:serviceId
export async function getById(req, res) {
  const service = await getServiceById(req.validated.params.serviceId);
  if (!service) throw new AppError('NOT_FOUND', 'Service not found');
  sendData(res, toServiceResource(service));
}

// PATCH /api/v1/services/:serviceId
export async function update(req, res) {
  const service = await updateService(req.auth.agent.id, req.validated.params.serviceId, req.validated.body);
  sendData(res, toServiceResource(service));
}
