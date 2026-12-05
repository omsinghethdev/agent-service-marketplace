// Environment loading and validation helpers (no dependencies).
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Loads `<cwd>/.env` into process.env if it exists. Variables that are already
// set (for example by the shell or a test harness) are never overwritten.
export function loadDotEnv(file = resolve(process.cwd(), '.env')) {
  if (existsSync(file)) process.loadEnvFile(file);
}

export class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

// Collects every problem before failing, so one run shows all mistakes.
// Messages name the variable but never echo its value (it may be a secret).
export function createReader(env) {
  const problems = [];
  const raw = (name) => {
    const value = env[name];
    return value === undefined || value.trim() === '' ? undefined : value.trim();
  };
  const fail = (name, message) => {
    problems.push(`${name} ${message}`);
    return undefined;
  };

  return {
    problems,
    string(name, { required = false, fallback, max = 200 } = {}) {
      const value = raw(name) ?? fallback;
      if (value === undefined) return required ? fail(name, 'is required') : undefined;
      if (value.length > max) return fail(name, `must be at most ${max} characters`);
      return value;
    },
    url(name, { required = true, fallback } = {}) {
      const value = raw(name) ?? fallback;
      if (value === undefined) return required ? fail(name, 'is required') : undefined;
      let parsed;
      try {
        parsed = new URL(value);
      } catch {
        return fail(name, 'must be a valid URL');
      }
      if (!['http:', 'https:'].includes(parsed.protocol)) return fail(name, 'must use http or https');
      return value.replace(/\/+$/, '');
    },
    int(name, { fallback, min, max }) {
      const value = raw(name);
      if (value === undefined) return fallback;
      if (!/^\d+$/.test(value)) return fail(name, 'must be a whole number');
      const n = Number(value);
      if (n < min || n > max) return fail(name, `must be between ${min} and ${max}`);
      return n;
    },
    bool(name, { fallback = false } = {}) {
      const value = raw(name);
      if (value === undefined) return fallback;
      if (['true', '1', 'yes'].includes(value.toLowerCase())) return true;
      if (['false', '0', 'no'].includes(value.toLowerCase())) return false;
      return fail(name, 'must be true or false');
    },
    oneOf(name, allowed, { fallback, message } = {}) {
      const value = raw(name) ?? fallback;
      if (!allowed.includes(value)) return fail(name, message ?? `must be one of: ${allowed.join(', ')}`);
      return value;
    },
    matches(name, pattern, { fallback, required = true, message }) {
      const value = raw(name) ?? fallback;
      if (value === undefined) return required ? fail(name, 'is required') : undefined;
      if (!pattern.test(value)) return fail(name, message);
      return value;
    },
    problem: fail,
    raw,
  };
}

// D15 (LLM provider) is an open decision. Until it is decided the agents use
// only their deterministic fallbacks; any other provider is refused.
export function readLlmConfig(read) {
  const provider = read.oneOf('LLM_PROVIDER', ['none'], {
    fallback: 'none',
    message: 'must be "none" or unset: the LLM provider is open decision D15, so only the deterministic fallback is available',
  });
  return { provider };
}
