import type { EngineStrength } from "./decision-engine";

/**
 * LOT AND TRADE COUNT BY SIGNAL STRENGTH.
 * Every displayed BUY/SELL signal executes automatically:
 *   Strong   → full selected lot;
 *   Moderate → half the selected lot, never below the broker minimum;
 *   Weak     → minimum broker lot only.
 * The number of trades is always the user's setting for every strength.
 * Moderate is rounded DOWN to the broker's lot step so halving never increases risk.
 */
export type BrokerLotLimits = {
  min?: number | null;
  max?: number | null;
  step?: number | null;
};

function positive(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function quantizeLot(value: number, limits: BrokerLotLimits): number {
  const min = positive(limits.min, 0.01);
  const step = positive(limits.step, min);
  const max = Math.max(min, positive(limits.max, value));
  const clamped = Math.min(max, Math.max(min, value));
  const steps = Math.max(0, Math.floor((clamped - min) / step + 1e-9));
  const rounded = Number((min + steps * step).toFixed(8));
  return Math.max(min, Math.min(max, rounded));
}

export function lotForStrength(
  selectedLot: number,
  strength: EngineStrength,
  limits: BrokerLotLimits = {},
): number {
  const min = positive(limits.min, 0.01);
  const selected = positive(selectedLot, min);
  if (strength === "STRONG") return selected;
  if (strength === "WEAK") return min;
  return quantizeLot(selected / 2, limits);
}

/** The user's trade count is always used; strength changes only the lot size. */
export function tradesForStrength(selectedTrades: number, _strength?: EngineStrength): number {
  const trades = Math.floor(Number(selectedTrades));
  return Number.isFinite(trades) && trades > 0 ? trades : 1;
}
