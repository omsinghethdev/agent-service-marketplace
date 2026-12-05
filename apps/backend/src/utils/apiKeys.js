import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// Agent API keys (ARCHITECTURE.md §8): "asm_" + 32 random bytes (base64url).
// Only the SHA-256 hash is stored. A salted hash is unnecessary because the
// key has 256 bits of entropy, and a deterministic hash allows lookup.

const API_KEY_PATTERN = /^asm_[A-Za-z0-9_-]{43}$/;
const DISPLAY_PREFIX_LENGTH = 8;

export function hashApiKey(apiKey) {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

export function generateApiKey() {
  const apiKey = `asm_${randomBytes(32).toString('base64url')}`;
  return { apiKey, hash: hashApiKey(apiKey), prefix: apiKey.slice(0, DISPLAY_PREFIX_LENGTH) };
}

export function isWellFormedApiKey(token) {
  return API_KEY_PATTERN.test(token);
}

// Constant-time string comparison. Both values are hashed first so their
// lengths are equal and the comparison time does not depend on the input.
export function safeEqual(a, b) {
  const digestA = createHash('sha256').update(String(a), 'utf8').digest();
  const digestB = createHash('sha256').update(String(b), 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}
