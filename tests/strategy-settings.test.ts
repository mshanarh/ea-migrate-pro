import { beforeEach, describe, expect, it } from "vitest";
import { ENGINE_RULES } from "../src/lib/decision-engine";
import {
  DEFAULT_STRATEGY_SETTINGS,
  lotForStrength,
  readExecuteAllSignals,
  setExecuteAllSignals,
  tradesForStrength,
} from "../src/lib/strategy-settings";

beforeEach(() => {
  window.localStorage.clear();
});

describe("strategy settings — Execute all signals", () => {
  it("defaults to OFF and is saved per user", () => {
    expect(DEFAULT_STRATEGY_SETTINGS.executeAllSignals).toBe(false);
    expect(readExecuteAllSignals("trader@example.com")).toBe(false);

    setExecuteAllSignals("trader@example.com", true);
    expect(readExecuteAllSignals("trader@example.com")).toBe(true);
    expect(readExecuteAllSignals("other@example.com")).toBe(false);
    expect(readExecuteAllSignals(undefined)).toBe(false);

    setExecuteAllSignals("trader@example.com", false);
    expect(readExecuteAllSignals("trader@example.com")).toBe(false);
  });

  it("sizes lots by strength: Strong full, Moderate half, Weak minimum", () => {
    const broker = { min: 0.01, max: 5, step: 0.01 };
    expect(lotForStrength(0.5, "STRONG", broker)).toBe(0.5);
    expect(lotForStrength(0.5, "MODERATE", broker)).toBe(0.25);
    expect(lotForStrength(0.01, "MODERATE", broker)).toBe(0.01);
    expect(lotForStrength(0.5, "WEAK", broker)).toBe(0.01);
  });

  it("rounds Moderate DOWN to the broker lot step and never below the broker minimum", () => {
    expect(lotForStrength(0.33, "MODERATE", { min: 0.02, max: 5, step: 0.02 })).toBe(0.16);
    expect(lotForStrength(0.05, "MODERATE", { min: 0.1, max: 5, step: 0.1 })).toBe(0.1);
    expect(lotForStrength(1, "WEAK", { min: 0.1, max: 5, step: 0.1 })).toBe(0.1);
  });

  it("widens the RSI limits to BUY up to 72 and SELL down to 28", () => {
    expect(ENGINE_RULES.rsiBuyMax).toBe(72);
    expect(ENGINE_RULES.rsiBuyMin).toBe(45);
    expect(ENGINE_RULES.rsiSellMin).toBe(28);
    expect(ENGINE_RULES.rsiSellMax).toBe(55);
  });

  it("places one position for Weak and keeps the selected count for Strong/Moderate", () => {
    expect(tradesForStrength(4, "WEAK")).toBe(1);
    expect(tradesForStrength(4, "MODERATE")).toBe(4);
    expect(tradesForStrength(4, "STRONG")).toBe(4);
  });
});
