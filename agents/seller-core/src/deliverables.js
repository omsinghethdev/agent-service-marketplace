// Deliverables stored under DELIVERABLES_DIR/<orderId>.json. A deliverable is
// written once and never changed (its hash is committed to the backend before
// payment, ARCHITECTURE.md §5.3), so a restart reuses the same bytes.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const sha256 = (content) => `sha256:${createHash('sha256').update(content).digest('hex')}`;

export function createDeliverableStore(dir) {
  const pathFor = (orderId) => {
    if (!UUID.test(orderId)) throw new Error('invalid order id');
    return join(dir, `${orderId.toLowerCase()}.json`);
  };

  return {
    has: (orderId) => UUID.test(orderId) && existsSync(pathFor(orderId)),
    read: (orderId) => readFileSync(pathFor(orderId)),
    // Returns the stored bytes, creating them with build() only the first time.
    getOrCreate(orderId, build) {
      const file = pathFor(orderId);
      if (!existsSync(file)) {
        mkdirSync(dir, { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, build());
        renameSync(tmp, file);
      }
      return readFileSync(file);
    },
  };
}
