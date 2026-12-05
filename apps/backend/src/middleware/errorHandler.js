import { env } from '../config/env.js';
import { AppError } from '../utils/AppError.js';
import { sendError } from '../utils/response.js';

const BODY_ERROR_MESSAGES = {
  'entity.parse.failed': 'Malformed JSON request body',
  'entity.too.large': 'Request body too large',
};

// express.json() (body-parser) marks its client errors with a `type` and a 4xx status.
function isBodyParserError(err) {
  return typeof err?.type === 'string' && Number.isInteger(err.status) && err.status >= 400 && err.status < 500;
}

// Central error handler (API_SPEC.md §1.3, §1.6). Express 5 forwards rejected
// async handlers here, so route handlers do not need try/catch.
export function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  if (err instanceof AppError) {
    return sendError(res, err.status, err.code, err.message, err.details);
  }

  if (isBodyParserError(err)) {
    return sendError(res, 400, 'VALIDATION_ERROR', BODY_ERROR_MESSAGES[err.type] ?? 'Invalid request body');
  }

  // Unexpected error: log the full error on the server, return a generic message.
  if (env.NODE_ENV !== 'test') {
    console.error(`[error] ${req.method} ${req.originalUrl}`, err);
  }
  return sendError(res, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
}
