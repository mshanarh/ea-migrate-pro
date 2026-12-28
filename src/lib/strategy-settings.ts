import { useCallback, useSyncExternalStore } from "react";
import type { EngineStrength } from "./decision-engine";

/**
 * PER-USER STRATEGY SETTINGS.
 *
 * The "Execute all signals" switch is saved on this device under the user's
 * own email key. It defaults to OFF, so the strict "Strong only" behaviour is
 * unchanged until the trader turns it ON.
 */
export type StrategySettings = {
  executeAllSignals: boolean;
};

export const DEFAULT_STRATEGY_SETTINGS: StrategySettings = {
  executeAllSignals: false,
};

const KEY_PREFIX = "eamp.strategy-settings.v1:";

function userKey(email: string | null | undefined): string {
  const clean = (email ?? "").trim().toLowerCase();
  return `${KEY_PREFIX}${clean || "guest"}`;
}

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Read the settings for one user. Missing or bad data means the defaults. */
export function readStrategySettings(email: string | null | undefined): StrategySettings {
  if (typeof window === "undefined") return { ...DEFAULT_STRATEGY_SETTINGS };
  try {
    const parsed = JSON.parse(window.localStorage.getItem(userKey(email)) ?? "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>)["executeAllSignals"];
      return { executeAllSignals: value === true };
    }
  } catch {
    /* unreadable storage — use defaults */
  }
  return { ...DEFAULT_STRATEGY_SETTINGS };
}

export function writeStrategySettings(
  email: string | null | undefined,
  next: StrategySettings,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      userKey(email),
      JSON.stringify({ executeAllSignals: next.executeAllSignals === true }),
    );
  } catch {
    /* storage full or blocked — the in-memory listeners still update */
  }
  notify();
}

export function readExecuteAllSignals(email: string | null | undefined): boolean {
  return readStrategySettings(email).executeAllSignals;
}

export function setExecuteAllSignals(email: string | null | undefined, value: boolean): void {
  writeStrategySettings(email, { executeAllSignals: value === true });
}

/** Live per-user switch for React screens. */
export function useExecuteAllSignals(email: string | null | undefined): [boolean, (value: boolean) => void] {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => readExecuteAllSignals(email),
    () => false,
  );
  const update = useCallback(
    (value: boolean) => {
      setExecuteAllSignals(email, value);
    },
    [email],
  );
  return [snapshot, update];
}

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

/**
 * Lot rule when "Execute all signals" is ON:
 *   Strong   → full selected lot;
 *   Moderate → half the selected lot, never below the broker minimum;
 *   Weak     → minimum broker lot only.
 * Rounded DOWN to the broker's lot step so halving never increases risk.
 */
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

/** Weak signals place one position per signal; Strong/Moderate keep the count. */
export function tradesForStrength(selectedTrades: number, strength: EngineStrength): number {
  if (strength === "WEAK") return 1;
  const trades = Math.floor(Number(selectedTrades));
  return Number.isFinite(trades) && trades > 0 ? trades : 1;
}
