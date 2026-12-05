// REST client for the marketplace backend (API_SPEC.md). Agents talk to the
// backend only through this client.
//
// - Network errors, timeouts, 5xx and 429 are retried with backoff (the backend's
//   safe-retry rules make repeating a request harmless, API_SPEC.md §1.7).
// - A 401 on an authenticated call means our key is unknown (for example after a
//   database reset): `onUnauthorized()` registers again and the call fails with
//   REAUTHENTICATED. It is NOT retried: its path or body may belong to the old
//   identity (for example /agents/<old id>), so the caller starts its next poll
//   from scratch with the new identity.
// - Other 4xx errors are returned to the caller as ApiError (no retry).
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(`${status} ${code}: ${message}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createBackendClient({
  baseUrl,
  log,
  getApiKey,
  onUnauthorized,
  retries = 3,
  retryDelayMs = 300,
  timeoutMs = 10_000,
  fetchImpl = fetch,
}) {
  async function once(method, path, { body, auth }) {
    const headers = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (auth) headers.authorization = `Bearer ${getApiKey()}`;
    const res = await fetchImpl(`${baseUrl}/api/v1${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // non-JSON body: handled below
    }
    return { status: res.status, json };
  }

  async function request(method, path, { body, auth = true } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) await sleep(retryDelayMs * 2 ** (attempt - 1));
      let res;
      try {
        res = await once(method, path, { body, auth });
      } catch (err) {
        lastError = err;
        log.warn(`backend unreachable: ${method} ${path}`, { attempt: attempt + 1, error: err.message });
        continue;
      }
      if (res.status >= 500 || res.status === 429) {
        // A 429 with a long retry hint (capability-test limit) is not worth waiting for here.
        const retryAfter = res.json?.error?.details?.retryAfterSeconds;
        lastError = new ApiError(res.status, res.json?.error?.code ?? 'HTTP_ERROR', res.json?.error?.message ?? 'server error', res.json?.error?.details);
        if (res.status === 429 && retryAfter > 5) throw lastError;
        log.warn(`backend error: ${method} ${path}`, { attempt: attempt + 1, status: res.status });
        continue;
      }
      if (res.status === 401 && auth && onUnauthorized) {
        log.warn('API key rejected (401); registering again');
        await onUnauthorized();
        throw new ApiError(401, 'REAUTHENTICATED', 'Registered again with a new identity; retry on the next poll');
      }
      if (res.status >= 400) {
        const error = res.json?.error ?? {};
        throw new ApiError(res.status, error.code ?? 'HTTP_ERROR', error.message ?? 'request failed', error.details);
      }
      return { status: res.status, ...(res.json ?? {}) };
    }
    throw lastError;
  }

  return {
    request,
    get: (path, opts) => request('GET', path, opts),
    post: (path, body, opts) => request('POST', path, { ...opts, body }),
  };
}
