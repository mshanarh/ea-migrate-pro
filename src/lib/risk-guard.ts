/**
 * THE RISK GUARD — checked before every order.
 *
 * The only batch limit is free margin: a new order is skipped when free margin
 * stays below 20% of equity. Every order must also carry a real stop loss and
 * take profit on the correct side.
 *
 * Pure: the caller passes the account numbers it read from the bridge.
 */

export const MIN_FREE_MARGIN_PERCENT = 20;

export type RiskGuardInput = {
  /** Account balance in account currency. */
  balance: number;
  /** Account equity in account currency. */
  equity: number;
  /** Free margin in account currency. */
  freeMargin: number;
  /**
   * Margin the batch needs (account currency). Zero when not estimated.
   * The per-order SL risk and open position count are not limited.
   */
  requiredMargin?: number;
};

export type RiskGuardVerdict = { allowed: true } | { allowed: false; reason: string };

export function checkRiskGuard(input: RiskGuardInput): RiskGuardVerdict {
  if (
    !Number.isFinite(input.balance) ||
    !Number.isFinite(input.equity) ||
    !Number.isFinite(input.freeMargin) ||
    input.balance <= 0 ||
    input.equity <= 0
  ) {
    return { allowed: false, reason: "Blocked: account balance or equity is unavailable — the risk guard cannot verify this batch." };
  }
  const margin = Math.max(0, Number(input.requiredMargin) || 0);
  const freeAfter = input.freeMargin - margin;
  const floor = input.equity * (MIN_FREE_MARGIN_PERCENT / 100);
  if (freeAfter < floor) {
    return { allowed: false, reason: "Blocked: not enough free margin" };
  }
  return { allowed: true };
}

/** Every order must carry a real stop loss and take profit on the correct side. */
export function hasRealStops(input: {
  side: "BUY" | "SELL";
  entry: number;
  stopLoss: number;
  takeProfit: number;
}): { ok: true } | { ok: false; reason: string } {
  const { side, entry, stopLoss, takeProfit } = input;
  if (![entry, stopLoss, takeProfit].every((v) => Number.isFinite(v) && v > 0)) {
    return { ok: false, reason: "Blocked: entry, stop loss and take profit must all be real prices above zero." };
  }
  if (side === "BUY") {
    if (!(stopLoss < entry && takeProfit > entry)) {
      return {
        ok: false,
        reason: `Blocked: BUY needs SL ${stopLoss} below entry ${entry} and TP ${takeProfit} above it.`,
      };
    }
  } else if (!(stopLoss > entry && takeProfit < entry)) {
    return {
      ok: false,
      reason: `Blocked: SELL needs SL ${stopLoss} above entry ${entry} and TP ${takeProfit} below it.`,
    };
  }
  // TP must be at least 1.5x the SL distance.
  const risk = Math.abs(entry - stopLoss);
  const reward = Math.abs(takeProfit - entry);
  if (!(risk > 0) || reward + 1e-9 < risk * 1.5) {
    return { ok: false, reason: "Blocked: take profit must be at least 1.5x the stop loss distance." };
  }
  return { ok: true };
}
