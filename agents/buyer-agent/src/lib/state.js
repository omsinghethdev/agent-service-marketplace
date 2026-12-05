// Local agent state (STATE_FILE, git-ignored): { agentId, apiKey, backendUrl, ... }.
// Writes are atomic (temp file + rename) and owner-readable only, so a crash
// never leaves a half-written file and the API key is not world-readable.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function createStateStore(file, initial = () => ({})) {
  let state = null;

  function load() {
    if (!existsSync(file)) {
      state = initial();
      return state;
    }
    try {
      state = { ...initial(), ...JSON.parse(readFileSync(file, 'utf8')) };
    } catch (err) {
      throw new Error(`STATE_FILE ${file} is not valid JSON (${err.message}). Fix or delete it.`);
    }
    return state;
  }

  function save() {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  }

  return {
    load,
    save,
    get: () => state ?? load(),
    // Replaces everything except the fields in `keep` (used after a re-registration).
    reset(keep = {}) {
      state = { ...initial(), ...keep };
      save();
      return state;
    },
  };
}
