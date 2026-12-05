import assert from 'node:assert/strict';

// Small JSON client for API tests: createApiClient(baseUrl) → { call, registerAgent }.
export function createApiClient(baseUrl) {
  async function call(method, path, { body, token } = {}) {
    const res = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, raw: text };
  }

  let counter = 0;
  async function registerAgent(role = 'seller', overrides = {}) {
    counter += 1;
    const body = {
      name: `${role} ${counter}`,
      role,
      ...(role === 'seller' ? { endpointUrl: `http://localhost:${4100 + counter}` } : {}),
      ...overrides,
    };
    const res = await call('POST', '/agents', { body });
    assert.equal(res.status, 201, res.raw);
    return { ...res.body.data.agent, apiKey: res.body.data.apiKey };
  }

  return { call, registerAgent };
}
