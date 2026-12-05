import { z } from 'zod';
import { SERVICE_TYPES, booleanQueryFlag, currencyCode, listQuery, moneyAmount, uuidParam } from './common.js';

// Request schemas for /api/v1/services (API_SPEC.md §6).

const title = z.string().trim().min(1).max(150);
const description = z.string().trim().max(5000);
const estDeliverySeconds = z.number().int().min(1).max(2147483647);

export const serviceIdParams = z.object({ serviceId: uuidParam });

export const createServiceBody = z.strictObject({
  serviceType: z.enum(SERVICE_TYPES),
  title,
  description: description.nullish(),
  basePrice: moneyAmount,
  currency: currencyCode,
  estDeliverySeconds,
});

// serviceType and currency are immutable, so they are not accepted here
// (strictObject rejects them as unrecognized keys).
export const updateServiceBody = z
  .strictObject({
    title: title.optional(),
    description: description.nullable().optional(),
    basePrice: moneyAmount.optional(),
    estDeliverySeconds: estDeliverySeconds.optional(),
    isActive: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, 'at least one updatable field is required');

export const SERVICE_SORT_FIELDS = {
  createdAt: 's.created_at',
  basePrice: 's.base_price',
};

export const listServicesQuery = listQuery(
  {
    serviceType: z.enum(SERVICE_TYPES).optional(),
    sellerId: uuidParam.optional(),
    // zod 4: .default() supplies the *output* value (a boolean), not the raw query string.
    isActive: booleanQueryFlag.default(true),
  },
  SERVICE_SORT_FIELDS,
);
