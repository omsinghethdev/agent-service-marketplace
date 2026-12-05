// Process harness for the agent-to-agent flow test. It starts the real backend
// (on the TEST database only) and the real agent processes, each with its own
// temporary directory for state and deliverables. Agents are configured only
// through environment variables; nothing is imported from the backend.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '../../..');
const BACKEND_DIR = join(ROOT, 'apps/backend');
const SELLER_ENTRY = join(ROOT, 'agents/seller-core/src/index.js');
const BUYER_ENTRY = join(ROOT, 'agents/buyer-agent/src/index.js');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The test database URL from apps/backend/.env (or the environment). Refuses
// anything whose database name does not end in "_test".
export function testDatabaseUrl() {
  let url = process.env.TEST_DATABASE_URL;
  if (!url) {
    try {
      url = parseEnv(readFileSync(join(BACKEND_DIR, '.env'), 'utf8')).TEST_DATABASE_URL;
    } catch {
      // handled below
    }
  }
  if (!url) throw new Error('TEST_DATABASE_URL is not set (apps/backend/.env)');
  const name = decodeURIComponent(new URL(url).pathname.slice(1));
  if (!name.endsWith('_test')) throw new Error('Refusing to run: TEST_DATABASE_URL must point to a *_test database');
  return url;
}

export async function freePort() {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

// Temp dirs hold test-only state files (test-database API keys); removed on exit.
const tempDirs = [];
process.on('exit', () => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
export function tempDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `asm-e2e-${label.replace(/\W+/g, '-')}-`));
  tempDirs.push(dir);
  return dir;
}

const baseEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME });

// Starts a child process and records its output lines.
export function startProcess(name, args, { cwd, env }) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  const onData = (chunk) => {
    for (const line of chunk.toString().split('\n')) if (line.trim()) lines.push(line);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  return {
    name,
    child,
    lines,
    exited,
    has: (pattern) => lines.some((l) => pattern.test(l)),
    count: (pattern) => lines.filter((l) => pattern.test(l)).length,
    async waitFor(pattern, timeoutMs = 30_000) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (lines.some((l) => pattern.test(l))) return;
        if (child.exitCode !== null) break;
        await sleep(50);
      }
      throw new Error(`${name}: timed out waiting for ${pattern}\n--- last output ---\n${lines.slice(-25).join('\n')}`);
    },
    async stop(signal = 'SIGTERM') {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      return exited;
    },
  };
}

export async function resetTestDatabase(url) {
  const p = startProcess('db-reset', ['scripts/reset.js', '--test', '--yes'], {
    cwd: BACKEND_DIR,
    env: { ...baseEnv(), TEST_DATABASE_URL: url, NODE_ENV: 'test' },
  });
  const { code } = await p.exited;
  if (code !== 0) throw new Error(`db reset failed:\n${p.lines.join('\n')}`);
}

export async function startBackend({ dbUrl, env = {} }) {
  const port = await freePort();
  const adminToken = randomBytes(24).toString('hex');
  const proc = startProcess('backend', ['src/server.js'], {
    cwd: BACKEND_DIR,
    env: {
      ...baseEnv(),
      NODE_ENV: 'test',
      PORT: String(port),
      DATABASE_URL: dbUrl,
      TEST_DATABASE_URL: dbUrl,
      ADMIN_TOKEN: adminToken,
      PAYMENT_PROVIDER: 'mock',
      TIME_SWEEP_INTERVAL_SECONDS: '1',
      ...env,
    },
  });
  await proc.waitFor(/Backend listening/, 15_000);
  const url = `http://127.0.0.1:${port}`;
  return { ...proc, url, adminToken, api: createAdminApi(url, adminToken) };
}

function createAdminApi(url, token) {
  return async (path) => {
    const res = await fetch(`${url}/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } });
    const body = await res.json();
    if (res.status >= 400) throw new Error(`GET ${path} -> ${res.status} ${JSON.stringify(body)}`);
    return body;
  };
}

// A seller process run from its own temp directory (so no local .env is read).
export async function startSeller(label, { backendUrl, dir = tempDir(label), port, env = {} }) {
  const gatePort = port ?? (await freePort());
  const proc = startProcess(label, [SELLER_ENTRY], {
    cwd: dir,
    env: {
      ...baseEnv(),
      BACKEND_URL: backendUrl,
      AGENT_NAME: label,
      STATE_FILE: join(dir, 'state.json'),
      DELIVERABLES_DIR: join(dir, 'deliverables'),
      PAYMENT_PROVIDER: 'mock',
      POLL_INTERVAL_MS: '250',
      PORT: String(gatePort),
      PUBLIC_URL: `http://127.0.0.1:${gatePort}`,
      SERVICE_TYPES: 'data_analysis',
      ...env,
    },
  });
  await proc.waitFor(/payment gate listening/, 10_000);
  return { ...proc, dir, port: gatePort, state: () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) };
}

export function startBuyer({ backendUrl, briefs, dir = tempDir('buyer'), env = {} }) {
  writeFileSync(join(dir, 'tasks.json'), JSON.stringify(briefs));
  const proc = startProcess('buyer', [BUYER_ENTRY], {
    cwd: dir,
    env: {
      ...baseEnv(),
      BACKEND_URL: backendUrl,
      AGENT_NAME: 'E2E Buyer',
      STATE_FILE: join(dir, 'state.json'),
      TASKS_FILE: join(dir, 'tasks.json'),
      PAYMENT_PROVIDER: 'mock',
      POLL_INTERVAL_MS: '250',
      SELLER_REQUEST_TIMEOUT_MS: '2000',
      EXIT_WHEN_DONE: 'true',
      ...env,
    },
  });
  return { ...proc, dir, state: () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) };
}

const CSV = [
  'region,value',
  ...[12, 15, 11, 14, 13, 16].map((v) => `north,${v}`),
  ...[9, 8, 11, 7, 10].map((v) => `south,${v}`),
  ...[20, 22, 19, 25].map((v) => `east,${v}`),
].join('\n');

export function brief(id, { maxBudget = '10.00', biddingWindowSeconds = 4, deliveryWindowSeconds = 600 } = {}) {
  return {
    id,
    brief: `Regional statistics for ${id}`,
    task: {
      serviceType: 'data_analysis',
      title: `E2E ${id}`,
      description: 'Per-region mean and median with a summary.',
      inputSpec: { dataset: CSV, outputFormat: 'json', requiredFields: ['region', 'mean', 'median', 'summary'] },
      maxBudget,
      currency: 'HBAR',
      biddingWindowSeconds,
      awardWindowSeconds: 60,
      deliveryWindowSeconds,
    },
  };
}

export async function waitUntil(check, { timeoutMs = 30_000, intervalMs = 200, label = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}`);
}
