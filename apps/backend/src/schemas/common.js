import { z } from 'zod';

// Shared enums (API_SPEC.md §1.8) and request-schema building blocks.

export const ROLES = ['buyer', 'seller'];
export const AGENT_STATUSES = ['pending_test', 'active', 'suspended'];
export const SERVICE_TYPES = [
  'data_collection',
  'data_cleaning',
  'data_analysis',
  'data_comparison',
  'report_generation',
];

export const TASK_STATUSES = ['open', 'bidding_closed', 'awarded', 'expired', 'cancelled'];
export const BID_STATUSES = ['pending', 'accepted', 'rejected', 'withdrawn'];
export const ORDER_STATUSES = [
  'created',
  'in_progress',
  'delivered',
  'paid',
  'completed',
  'verification_failed',
  'failed',
  'cancelled',
];
export const PAYMENT_PROVIDERS = ['mock', 'x402'];
export const TRANSACTION_STATUSES = ['pending', 'confirmed', 'failed'];

export const uuidParam = z.uuid();

// Money in requests (API_SPEC.md §1.1): a decimal string that fits NUMERIC(20,8), greater than 0.
export const moneyAmount = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,8})?$/, 'must be a decimal string with up to 12 integer digits and 8 decimal places')
  .refine((value) => /[1-9]/.test(value), 'must be greater than 0');

// Currency code (asset still open, PRD.md D1): 2–10 upper-case letters or digits.
export const currencyCode = z
  .string()
  .trim()
  .regex(/^[A-Z0-9]{2,10}$/, 'must be 2–10 upper-case letters or digits, such as HBAR');

// "true" / "false" query flags.
export const booleanQueryFlag = z.enum(['true', 'false']).transform((value) => value === 'true');

// Pagination and sorting (API_SPEC.md §1.4). `sortFields` maps API field
// names to SQL expressions; only these can be sorted on.
export function listQuery(shape, sortFields) {
  const sortValues = Object.keys(sortFields).flatMap((field) => [field, `-${field}`]);
  return z.object({
    ...shape,
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
    sort: z.enum(sortValues).default('-createdAt'),
  });
}

// "-field" → { column, direction } using the whitelist above.
export function resolveSort(sort, sortFields) {
  const descending = sort.startsWith('-');
  const field = descending ? sort.slice(1) : sort;
  return { column: sortFields[field], direction: descending ? 'DESC' : 'ASC' };
}
