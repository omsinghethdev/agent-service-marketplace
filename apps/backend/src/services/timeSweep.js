import { applyTaskTransitions } from './tasks.service.js';

// In-process sweep for time-based transitions (ARCHITECTURE.md §9, PRD.md D11).
// Step 6 covers tasks (open → bidding_closed → expired); order transitions are
// added with orders (Step 7). Runs are never overlapped. Returns a stop function.
export function startTimeSweep({ intervalSeconds, log = console }) {
  let running = false;

  async function runOnce() {
    if (running) return;
    running = true;
    try {
      await applyTaskTransitions();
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
