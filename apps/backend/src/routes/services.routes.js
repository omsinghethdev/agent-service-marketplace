import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { authenticate, requireActiveSeller, requireAgent } from '../middleware/auth.js';
import {
  createServiceBody,
  listServicesQuery,
  serviceIdParams,
  updateServiceBody,
} from '../schemas/services.schemas.js';
import * as services from '../controllers/services.controller.js';

export const servicesRouter = Router();

// Credentials are optional on the read routes but, if sent, must be valid.
servicesRouter.use(authenticate);

servicesRouter.post('/', requireAgent, requireActiveSeller, validate({ body: createServiceBody }), services.create);
servicesRouter.get('/', validate({ query: listServicesQuery }), services.list);
servicesRouter.get('/:serviceId', validate({ params: serviceIdParams }), services.getById);
servicesRouter.patch(
  '/:serviceId',
  requireAgent,
  requireActiveSeller,
  validate({ params: serviceIdParams, body: updateServiceBody }),
  services.update,
);
