import { describe, expect, it } from "vitest";
import { ENGINE_RULES } from "../src/lib/decision-engine";
import { lotForStrength, tradesForStrength } from "../src/lib/strength-sizing";

describe("strength sizing — lot and trade count", () => {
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

  it("keeps the selected trade count for every strength", () => {
    expect(tradesForStrength(4, "WEAK")).toBe(4);
    expect(tradesForStrength(4, "MODERATE")).toBe(4);
    expect(tradesForStrength(4, "STRONG")).toBe(4);
  });

  it("uses 3 orders when 3 trades are set with a Weak signal", () => {
    expect(tradesForStrength(3, "WEAK")).toBe(3);
  });

  it("widens the RSI limits to BUY up to 72 and SELL down to 28", () => {
    expect(ENGINE_RULES.rsiBuyMax).toBe(72);
    expect(ENGINE_RULES.rsiBuyMin).toBe(45);
    expect(ENGINE_RULES.rsiSellMin).toBe(28);
    expect(ENGINE_RULES.rsiSellMax).toBe(55);
  });
});
