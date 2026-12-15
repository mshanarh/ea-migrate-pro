/**
 * ANALYZE HAS PRIORITY OVER BACKGROUND POLLS.
 *
 * The bridge runs one MT5 session behind a single lock, and on the Ubuntu
 * server (MetaTrader under Wine) each read is slow. A background poll —
 * `/positions/list` or `/scalper/status` — that lands while an analyze request
 * is in flight queues the price/candle request behind it. While an analyze
 * request is running, pollers therefore skip their tick and try again on the
 * next one. The pollers also never start a new poll while the previous one is
 * still running.
 *
 * This is a plain module-level counter so every screen and hook shares it.
 */

let analyzeDepth = 0;

/**
 * Mark the start of an analyze request. Returns the release function; call it
 * when the request has finished, on success and on failure.
 */
export function beginAnalyzeRequest(): () => void {
  analyzeDepth += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    analyzeDepth = Math.max(0, analyzeDepth - 1);
  };
}

/** True while at least one analyze request is running. */
export function isAnalyzeRequestRunning(): boolean {
  return analyzeDepth > 0;
}
