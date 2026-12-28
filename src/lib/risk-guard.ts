/**
 * THE RISK GUARD — checked before every order.
 *
 * Blocks an order batch when:
 *   • the total SL risk of the batch is more than 5% of the balance;
 *   • free margin after the order would be below 50% of equity;
 *   • the batch would take open positions on the symbol past 2;
 *   • an order has no real stop loss or take profit.
 *
 * Pure: the caller passes the account numbers it read from the bridge.
 */

export const MAX_BATCH_RISK_PERCENT = 5;
export const MIN_FREE_MARGIN_PERCENT = 50;
export const MAX_OPEN_POSITIONS_PER_SYMBOL = 2;

export type RiskGuardInput = {
  /** Account balance in account currency. */
  balance: number;
  /** Account equity in account currency. */
  equity: number;
  /** Free margin in account currency. */
  freeMargin: number;
  /** Account-currency loss if every order in the batch hits its stop loss. */
  totalSlRisk: number;
  /** Margin the batch needs (account currency). Zero when not estimated. */
  requiredMargin?: number;
  /** Open positions already on this symbol. */
  openPositionsOnSymbol: number;
  /** Orders the batch wants to send. */
  orders: number;
};

export type RiskGuardVerdict = { allowed: true } | { allowed: false; reason: string };

export function checkRiskGuard(input: RiskGuardInput): RiskGuardVerdict {
  const orders = Math.floor(Number(input.orders));
  if (!Number.isFinite(orders) || orders < 1) {
    return { allowed: false, reason: "Blocked: no orders to check." };
  }
  if (
    !Number.isFinite(input.balance) ||
    !Number.isFinite(input.equity) ||
    !Number.isFinite(input.freeMargin) ||
    input.balance <= 0 ||
    input.equity <= 0
  ) {
    return { allowed: false, reason: "Blocked: account balance or equity is unavailable — the risk guard cannot verify this batch." };
  }
  const open = Math.max(0, Math.floor(Number(input.openPositionsOnSymbol) || 0));
  if (open + orders > MAX_OPEN_POSITIONS_PER_SYMBOL) {
    return {
      allowed: false,
      reason: `Blocked: max ${MAX_OPEN_POSITIONS_PER_SYMBOL} open positions per symbol — ${open} already open and ${orders} requested.`,
    };
  }
  const totalRisk = Number(input.totalSlRisk);
  if (!Number.isFinite(totalRisk) || totalRisk < 0) {
    return { allowed: false, reason: "Blocked: batch SL risk could not be measured — the order is blocked." };
  }
  const maxRisk = input.balance * (MAX_BATCH_RISK_PERCENT / 100);
  if (totalRisk > maxRisk) {
    return {
      allowed: false,
      reason: `Blocked: batch SL risk too high — ${totalRisk.toFixed(2)} is more than ${MAX_BATCH_RISK_PERCENT}% of balance ${input.balance.toFixed(2)} (max ${maxRisk.toFixed(2)}).`,
    };
  }
  const margin = Math.max(0, Number(input.requiredMargin) || 0);
  const freeAfter = input.freeMargin - margin;
  const floor = input.equity * (MIN_FREE_MARGIN_PERCENT / 100);
  if (freeAfter < floor) {
    return {
      allowed: false,
      reason: `Blocked: free margin too low — after the order ${freeAfter.toFixed(2)} would be below ${MIN_FREE_MARGIN_PERCENT}% of equity ${input.equity.toFixed(2)} (needs at least ${floor.toFixed(2)}).`,
    };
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
  return { ok: true };
}
