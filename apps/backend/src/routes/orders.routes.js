import { Router } from 'express';
import { validate } from '../middleware/validate.js';
import { authenticate, requireAgent, requireAuth, requireBuyer } from '../middleware/auth.js';
import {
  createOrderBody,
  deliverOrderBody,
  listOrdersQuery,
  orderIdParams,
  paymentBody,
  startOrderBody,
  verificationBody,
} from '../schemas/orders.schemas.js';
import * as orders from '../controllers/orders.controller.js';

export const ordersRouter = Router();

// Orders are never public: every route needs credentials. Ownership (buyer or
// seller of the order) is checked in the service layer.
ordersRouter.use(authenticate);

ordersRouter.post('/', requireAgent, requireBuyer, validate({ body: createOrderBody }), orders.create);
ordersRouter.get('/', requireAuth, validate({ query: listOrdersQuery }), orders.list);
ordersRouter.get('/:orderId', requireAuth, validate({ params: orderIdParams }), orders.getById);

ordersRouter.post('/:orderId/start', requireAgent, validate({ params: orderIdParams, body: startOrderBody }), orders.start);
ordersRouter.post(
  '/:orderId/delivery',
  requireAgent,
  validate({ params: orderIdParams, body: deliverOrderBody }),
  orders.deliver,
);
ordersRouter.post('/:orderId/payment', requireAgent, validate({ params: orderIdParams, body: paymentBody }), orders.pay);
ordersRouter.post(
  '/:orderId/verification',
  requireAgent,
  validate({ params: orderIdParams, body: verificationBody }),
  orders.verify,
);
