// Application errors with the codes defined in API_SPEC.md §1.6.
// Each code maps to exactly one HTTP status, so callers only choose the code.

export const ERROR_STATUS = Object.freeze({
  VALIDATION_ERROR: 400,
  DEADLINE_INVALID: 400,
  BID_EXCEEDS_BUDGET: 400,
  CURRENCY_MISMATCH: 400,
  PAYMENT_PROVIDER_MISMATCH: 400,
  PAYMENT_MISMATCH: 400,
  PAYMENT_VERIFICATION_FAILED: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  AGENT_NOT_ACTIVE: 403,
  AGENT_SUSPENDED: 403,
  NOT_FOUND: 404,
  DUPLICATE_RESOURCE: 409,
  INVALID_STATE_TRANSITION: 409,
  BIDDING_CLOSED: 409,
  BIDDING_STILL_OPEN: 409,
  AWARD_WINDOW_CLOSED: 409,
  DELIVERY_WINDOW_CLOSED: 409,
  ALREADY_PAID: 409,
  CAPABILITY_TEST_ALREADY_GRADED: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  UPSTREAM_ERROR: 502,
  PAYMENT_PROVIDER_UNAVAILABLE: 503,
});

export class AppError extends Error {
  constructor(code, message, details = {}) {
    if (!Object.hasOwn(ERROR_STATUS, code)) {
      throw new TypeError(`Unknown error code: ${code}`);
    }
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.details = details;
  }
}
