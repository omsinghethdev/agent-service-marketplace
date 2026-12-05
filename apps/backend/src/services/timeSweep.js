import { applyTaskTransitions } from './tasks.service.js';
import { applyOrderTransitions } from './orders.service.js';

// In-process sweep for time-based transitions (ARCHITECTURE.md §9, PRD.md D11):
// tasks (open → bidding_closed → expired) and orders (DELIVERY_TIMEOUT,
// PAYMENT_TIMEOUT, auto-complete). Mock transactions are created confirmed, so
// there are no pending transactions to re-check until x402 exists (P1).
// Runs are never overlapped. Returns a stop function.
export function startTimeSweep({ intervalSeconds, log = console }) {
  let running = false;

  async function runOnce() {
    if (running) return;
    running = true;
    try {
      await applyTaskTransitions();
      await applyOrderTransitions();
    } catch (err) {
      log.error(`[sweep] failed: ${err.code ?? ''} ${err.message}`.trim());
    } finally {
      running = false;
    }
  }

  const timer = setInterval(runOnce, intervalSeconds * 1000);
  timer.unref();
  runOnce();

  return () => clearInterval(timer);
}
