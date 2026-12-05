// GET /api/v1/health: liveness check. Returns a flat object without the
// { data } envelope; this is a documented, permanent exception (API_SPEC.md §1.3, PRD.md D19).
export function getHealth(_req, res) {
  res.json({ status: 'ok', service: 'agent-marketplace-backend', timestamp: new Date().toISOString() });
}
