import { AppError } from '../utils/AppError.js';

// In-memory, per-IP rate limits for write requests (API_SPEC.md §1.10).
// GET, HEAD and OPTIONS are never limited. Counters live in this process only:
// they reset on restart and are not shared between instances, which is enough
// for the single-instance hackathon deployment (ARCHITECTURE.md §8, §14).

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

// Fixed-window counter keyed by client address. At most `maxKeys` addresses
// are tracked: expired windows are pruned first, then the oldest entries.
export function createFixedWindowCounter({ limit, windowMs, now = Date.now, maxKeys = 10_000 }) {
  const windows = new Map();

  function prune(time) {
    for (const [key, entry] of windows) {
      if (entry.resetAt <= time) windows.delete(key);
    }
    for (const key of windows.keys()) {
      if (windows.size < maxKeys) break;
      windows.delete(key);
    }
  }

  return {
    hit(key) {
      const time = now();
      let entry = windows.get(key);
      if (!entry || entry.resetAt <= time) {
        windows.delete(key);
        if (windows.size >= maxKeys) prune(time);
        entry = { count: 0, resetAt: time + windowMs };
        windows.set(key, entry);
      }
      entry.count += 1;
      return {
        allowed: entry.count <= limit,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - time) / 1000)),
      };
    },
    size: () => windows.size,
  };
}

// Mounted on /api/v1. `writesPerMinute` covers every write request;
// `registrationsPerHour` additionally covers POST /agents. A limit of 0
// disables that counter.
export function createWriteRateLimit({ writesPerMinute, registrationsPerHour, now = Date.now, maxKeys } = {}) {
  const writes = writesPerMinute > 0
    ? createFixedWindowCounter({ limit: writesPerMinute, windowMs: MINUTE_MS, now, maxKeys })
    : null;
  const registrations = registrationsPerHour > 0
    ? createFixedWindowCounter({ limit: registrationsPerHour, windowMs: HOUR_MS, now, maxKeys })
    : null;

  function reject(res, retryAfterSeconds, message) {
    res.set('Retry-After', String(retryAfterSeconds));
    throw new AppError('RATE_LIMITED', message, { retryAfterSeconds });
  }

  return function writeRateLimit(req, res, next) {
    if (!WRITE_METHODS.has(req.method)) return next();

    // req.ip honours the `trust proxy` setting (TRUST_PROXY), so behind a
    // proxy it is the client address, not the proxy's.
    const key = req.ip ?? req.socket?.remoteAddress ?? 'unknown';

    const path = req.path.replace(/\/+$/, '').toLowerCase();
    if (registrations && req.method === 'POST' && path === '/agents') {
      const result = registrations.hit(key);
      if (!result.allowed) {
        return reject(res, result.retryAfterSeconds, 'Too many agent registrations from this address; try again later');
      }
    }

    if (writes) {
      const result = writes.hit(key);
      if (!result.allowed) {
        return reject(res, result.retryAfterSeconds, 'Too many write requests from this address; try again later');
      }
    }

    return next();
  };
}
