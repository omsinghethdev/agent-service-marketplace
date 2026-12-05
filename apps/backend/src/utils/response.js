// Response helpers for the envelope in API_SPEC.md §1.3.
// GET /api/v1/health is the documented exception and does not use these.

export function sendData(res, data, status = 200) {
  return res.status(status).json({ data });
}

export function sendList(res, items, { limit, offset, total }) {
  return res.status(200).json({ data: items, pagination: { limit, offset, total } });
}

export function sendError(res, status, code, message, details = {}) {
  return res.status(status).json({ error: { code, message, details } });
}
