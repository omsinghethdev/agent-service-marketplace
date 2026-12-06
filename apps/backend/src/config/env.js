import 'dotenv/config';
import { z } from 'zod';

// Validated environment configuration (ARCHITECTURE.md §10.1).
// Error messages never include the submitted values, so secrets such as
// DATABASE_URL cannot leak into logs.

const POSTGRES_URL_MESSAGE = 'must be a postgres:// or postgresql:// connection URL';
const CORS_ORIGIN_MESSAGE =
  'must be a comma-separated list of exact origins such as http://localhost:3000 ("*" is not allowed)';

function isPostgresUrl(value) {
  try {
    const { protocol } = new URL(value);
    return protocol === 'postgres:' || protocol === 'postgresql:';
  } catch {
    return false;
  }
}

function parseOrigins(value) {
  return value
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function isExactOrigin(value) {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value;
  } catch {
    return false;
  }
}

const postgresUrl = z.string({ error: 'is required' }).refine(isPostgresUrl, POSTGRES_URL_MESSAGE);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: postgresUrl,
  TEST_DATABASE_URL: postgresUrl.optional(),
  // Shared admin credential (ARCHITECTURE.md §8). Admin access is disabled when unset.
  ADMIN_TOKEN: z.string().min(32, 'must be at least 32 characters').optional(),
  CORS_ORIGIN: z
    .string()
    .default('http://localhost:3000')
    .refine((value) => {
      const origins = parseOrigins(value);
      return origins.length > 0 && origins.every(isExactOrigin);
    }, CORS_ORIGIN_MESSAGE)
    .transform(parseOrigins),
  // Capability tests (PRD.md FR-10, FR-11). The threshold is stored in NUMERIC(4,3), so at most 3 decimals.
  CAPABILITY_TEST_PASS_THRESHOLD: z.coerce
    .number()
    .gt(0)
    .max(1)
    .refine((value) => Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-9, 'must have at most 3 decimal places')
    .default(0.8),
  CAPABILITY_TEST_MAX_PER_HOUR: z.coerce.number().int().min(1).max(100).default(3),
  // Tasks (PRD.md FR-15, D9) and time-based transitions (ARCHITECTURE.md §9, D11).
  TASK_AWARD_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(300),
  TIME_SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(3600).default(10),
  // Payment (ARCHITECTURE.md §5). Only the mock provider exists; x402 is pending
  // validation (PRD.md §12) and must stay disabled until the spike passes.
  PAYMENT_PROVIDER: z
    .enum(['mock'], { error: 'must be "mock" (x402 is pending validation and not available yet)' })
    .default('mock'),
  // Order time windows (PRD.md FR-25, FR-31, D17).
  ORDER_DELIVERY_GRACE_SECONDS: z.coerce.number().int().min(1).max(86400).default(120),
  ORDER_PAYMENT_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(600),
  ORDER_VERIFICATION_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(600),
  // Per-IP limits for write requests (API_SPEC.md §1.10). 0 disables a limit.
  RATE_LIMIT_WRITES_PER_MINUTE: z.coerce.number().int().min(0).max(100000).default(120),
  RATE_LIMIT_REGISTRATIONS_PER_HOUR: z.coerce.number().int().min(0).max(100000).default(20),
  // Number of reverse-proxy hops in front of the app (Express `trust proxy`).
  // 0 (default) uses the socket address; set 1 behind one proxy such as Render.
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
});

export class EnvValidationError extends Error {
  constructor(issues) {
    const lines = issues.map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`);
    super(`Invalid environment configuration:\n${lines.join('\n')}\nSee apps/backend/.env.example.`);
    this.name = 'EnvValidationError';
  }
}

export function loadEnv(source = process.env) {
  // Treat empty strings as "not set" so defaults apply and required checks fire.
  const input = {};
  for (const key of Object.keys(envSchema.shape)) {
    const value = source[key];
    input[key] = value === undefined || value.trim() === '' ? undefined : value.trim();
  }

  const result = envSchema.safeParse(input);
  if (!result.success) {
    throw new EnvValidationError(result.error.issues);
  }
  return Object.freeze(result.data);
}

function loadEnvOrExit() {
  try {
    return loadEnv();
  } catch (err) {
    if (err instanceof EnvValidationError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

export const env = loadEnvOrExit();
