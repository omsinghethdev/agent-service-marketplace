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

export const uuidParam = z.uuid();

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
