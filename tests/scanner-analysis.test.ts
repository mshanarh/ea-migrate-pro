import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeScannerChart, type ScannerCandle } from "../src/lib/scanner-analysis";
import { fetchLiveCandles, type BridgeCredentials } from "../src/lib/auto-trade";
import { strictTrendSeries } from "./breakout-fixtures";

/**
 * SCANNER ANALYSIS — strict shared rules, NO TRADE is a real answer.
 *
 * BUY only when the higher timeframe is bullish, the entry timeframe makes
 * higher highs and higher lows, RSI is 45–72, the last closed candle is bullish,
 * price is not within 0.5 ATR of resistance and not chasing EMA20. SELL is the
 * mirror. Ties/conflicts = NO TRADE with reasons.
 */

const M15_SECONDS = 15 * 60;

function strict(direction: "BUY" | "SELL", base: number, forming = false): ScannerCandle[] {
  return strictTrendSeries({ direction, base, forming }).candles as ScannerCandle[];
}

function flatCandles(bars: number): ScannerCandle[] {
  const candles: ScannerCandle[] = [];
  let high = true;
  for (let i = 0; i < bars; i += 1) {
    const open = 100;
    const close = high ? 100.1 : 99.9;
    high = !high;
    candles.push({
      time: 1_700_000_000 + i * M15_SECONDS,
      open,
      high: 100.2,
      low: 99.8,
      close,
    });
  }
  return candles;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Scanner analysis uses the shared decision engine", () => {
  it("a confirmed uptrend returns BUY with a stop below entry and TP1 >= 1.5R", () => {
    const candles = strict("BUY", 2600);
    const htf = strict("BUY", 2600);
    const lastClose = candles[candles.length - 1]!.close;
    const result = analyzeScannerChart({
      symbol: "XAUUSDm",
      timeframe: "M15",
      candles,
      higherTimeframeCandles: htf,
      candlesAreCompleted: true,
      bid: lastClose - 0.5,
      ask: lastClose + 0.5,
      digits: 3,
    });

    expect(result.direction).toBe("BUY");
    expect(result.strength).toBe("STRONG");
    expect(result.executable).toBe(true);
    expect(result.confidencePercent).toBe(100);
    expect(result.rulesPassed).toBe(result.rulesTotal);
    expect(result.shortReason).toBeNull();
    expect(result.tieBreaker).toBeNull();
    expect(result.ema50).not.toBeNull();
    expect(result.ema200).not.toBeNull();
    expect(result.ema50!).toBeGreaterThan(result.ema200!);
    expect(result.entry).not.toBeNull();
    expect(result.stopLoss!).toBeLessThan(result.entry!);
    expect(result.takeProfit1!).toBeGreaterThan(result.entry!);
    const risk = result.entry! - result.stopLoss!;
    expect(result.takeProfit1! - result.entry!).toBeGreaterThanOrEqual(1.5 * risk - 1e-6);
    expect(result.reasons.join(" ")).toMatch(/Higher timeframe M30 is bullish|BUY:/i);
    expect(result.summary.startsWith("BUY")).toBe(true);
  });

  it("a confirmed downtrend returns SELL with the mirrored levels", () => {
    const candles = strict("SELL", 1.2);
    const htf = strict("SELL", 1.2);
    const lastClose = candles[candles.length - 1]!.close;
    const result = analyzeScannerChart({
      symbol: "EURUSD",
      timeframe: "H1",
      candles,
      higherTimeframeCandles: htf,
      candlesAreCompleted: true,
      bid: lastClose - 0.0002,
      ask: lastClose + 0.0002,
      digits: 5,
    });

    expect(result.direction).toBe("SELL");
    expect(result.ema50!).toBeLessThan(result.ema200!);
    expect(result.stopLoss!).toBeGreaterThan(result.entry!);
    expect(result.takeProfit1!).toBeLessThan(result.entry!);
    const risk = result.stopLoss! - result.entry!;
    expect(result.entry! - result.takeProfit1!).toBeGreaterThanOrEqual(1.5 * risk - 1e-6);
  });

  it("a flat mixed market still shows a side, strength and waiting reason — never NO TRADE", () => {
    const result = analyzeScannerChart({
      symbol: "EURUSD",
      timeframe: "M15",
      candles: flatCandles(300),
      higherTimeframeCandles: strict("BUY", 100),
      candlesAreCompleted: true,
      bid: 99.99,
      ask: 100.01,
      digits: 2,
    });

    expect(["BUY", "SELL"]).toContain(result.direction);
    expect(["MODERATE", "WEAK"]).toContain(result.strength);
    expect(result.executable).toBe(false);
    expect(result.strength).not.toBe("STRONG");
    expect(result.shortReason).toMatch(/^Waiting for confirmation:/);
    expect(result.summary).toMatch(/^(BUY|SELL) (Moderate|Weak) — Waiting for confirmation:/);
    expect(result.summary).not.toMatch(/NO TRADE/i);
    expect(result.tieBreaker).toBeNull();
    expect(result.entry).toBeNull();
    expect(result.stopLoss).toBeNull();
    expect(result.takeProfit1).toBeNull();
    expect(result.reasons.length).toBeGreaterThan(0);
    expect(result.reasons.join(" ")).toMatch(/higher highs|lower highs|no clean/i);
  });

  it("Execute all signals ON gives Moderate/Weak signals swing levels and executes", () => {
    const candles = strict("BUY", 100);
    const result = analyzeScannerChart({
      symbol: "EURUSD",
      timeframe: "M15",
      candles,
      higherTimeframeCandles: strict("SELL", 100),
      candlesAreCompleted: true,
      bid: candles[candles.length - 1]!.close,
      ask: candles[candles.length - 1]!.close,
      digits: 5,
      executeAllSignals: true,
    });

    expect(result.direction).toBe("BUY");
    expect(result.strength).toBe("MODERATE");
    expect(result.executable).toBe(true);
    expect(result.shortReason).toBeNull();
    expect(result.entry).not.toBeNull();
    expect(result.stopLoss).not.toBeNull();
    expect(result.takeProfit1).not.toBeNull();
    const risk = Math.abs(result.entry! - result.stopLoss!);
    expect(Math.abs(result.takeProfit1! - result.entry!)).toBeGreaterThanOrEqual(1.5 * risk - 1e-6);
    expect(result.summary).not.toMatch(/Waiting for confirmation/i);
  });

  it("conflicting timeframes keep the stronger side as Moderate and block execution", () => {
    const candles = strict("BUY", 100);
    const result = analyzeScannerChart({
      symbol: "EURUSD",
      timeframe: "M15",
      candles,
      higherTimeframeCandles: strict("SELL", 100),
      candlesAreCompleted: true,
      bid: candles[candles.length - 1]!.close,
      ask: candles[candles.length - 1]!.close,
      digits: 5,
    });

    expect(result.direction).toBe("BUY");
    expect(result.strength).toBe("MODERATE");
    expect(result.executable).toBe(false);
    expect(result.confidencePercent).toBe(Math.round((5 / 6) * 100));
    expect(result.shortReason).toMatch(/^Waiting for confirmation: higher timeframe trend/);
    expect(result.reasons.join(" ")).toMatch(/higher timeframe/i);
  });

  it("uses the weighted factors (trend highest) and exposes them", () => {
    const candles = strict("BUY", 2600);
    const lastClose = candles[candles.length - 1]!.close;
    const result = analyzeScannerChart({
      symbol: "XAUUSDm",
      timeframe: "M15",
      candles,
      higherTimeframeCandles: candles,
      candlesAreCompleted: true,
      bid: lastClose - 0.5,
      ask: lastClose + 0.5,
      digits: 3,
    });

    expect(result.factors.map((factor) => factor.name)).toEqual([
      "Trend (EMA 50/200)",
      "Price vs EMA 50",
      "RSI(14)",
      "Candle pattern",
      "Support/resistance",
    ]);
    const weights = result.factors.map((factor) => factor.weight);
    expect(weights).toEqual([...weights].sort((a, b) => b - a));
    expect(result.confidencePercent).toBeGreaterThanOrEqual(0);
    expect(result.confidencePercent).toBeLessThanOrEqual(100);
    expect(result.confidencePercent).toBe(Math.round((result.rulesPassed / result.rulesTotal) * 100));
  });

  it("newest-first rows, duplicate timestamps and a forming bar still read BUY for an uptrend", () => {
    const base = strict("BUY", 2600);
    const completed = base;
    const firstTime = completed[0]!.time;
    const lastCompleted = completed[completed.length - 1]!;
    // Duplicate one timestamp, reverse the whole array (newest first) and
    // append a still-forming bar that crashes hard — the opposite side.
    const duplicated: ScannerCandle[] = [...completed, { ...completed[100]! }];
    const forming: ScannerCandle = {
      time: lastCompleted.time + M15_SECONDS,
      open: lastCompleted.close,
      high: lastCompleted.close,
      low: lastCompleted.close * 0.5,
      close: lastCompleted.close * 0.5,
    };
    const messy = [forming, ...duplicated].reverse();

    const result = analyzeScannerChart({
      symbol: "XAUUSDm",
      timeframe: "M15",
      candles: messy,
      higherTimeframeCandles: completed,
      bid: lastCompleted.close - 0.5,
      ask: lastCompleted.close + 0.5,
      digits: 3,
    });

    expect(result.direction).toBe("BUY");
    expect(result.candleCount).toBe(completed.length);
    expect(result.firstCandleTime).toBe(firstTime);
    expect(result.lastCandleTime).toBe(lastCompleted.time);
    expect(result.lastClose).toBeCloseTo(lastCompleted.close, 6);
  });

  it("uses the mid price ((bid + ask) / 2), not ask or bid alone", () => {
    const result = analyzeScannerChart({
      symbol: "EURUSD",
      timeframe: "M15",
      candles: flatCandles(300),
      candlesAreCompleted: true,
      bid: 99,
      ask: 101,
      digits: 2,
    });

    expect(result.price).toBe(100);
  });

  it("does not drop a second bar when the caller already removed the forming candle", () => {
    const completed = strict("BUY", 2600);
    const result = analyzeScannerChart({
      symbol: "XAUUSDm",
      timeframe: "M15",
      candles: completed,
      higherTimeframeCandles: completed,
      candlesAreCompleted: true,
      bid: completed[completed.length - 1]!.close - 0.5,
      ask: completed[completed.length - 1]!.close + 0.5,
      digits: 3,
    });

    expect(result.candleCount).toBe(260);
    expect(result.direction).toBe("BUY");
    expect(result.why.trend).toContain("UP");
    expect(result.why.bullScore).toBeGreaterThan(result.why.bearScore);
  });

  it("exposes the debug facts used by the collapsed line under the result", () => {
    const candles = strict("BUY", 100);
    const result = analyzeScannerChart({
      symbol: "EURUSD",
      timeframe: "M15",
      candles,
      higherTimeframeCandles: candles,
      candlesAreCompleted: true,
      bid: 100,
      ask: 100.0002,
      digits: 5,
    });

    expect(result.candleCount).toBe(260);
    expect(result.firstCandleTime).not.toBeNull();
    expect(result.lastCandleTime).not.toBeNull();
    expect(result.lastClose).not.toBeNull();
    expect(result.ema50).not.toBeNull();
    expect(result.ema200).not.toBeNull();
    expect(result.rsi).not.toBeNull();
    expect(result.bullScore).toBeGreaterThan(0);
  });
});

describe("fetchLiveCandles asks for enough history for EMA 200", () => {
  it("requests at least 250 candles and returns completed, oldest-first candles", async () => {
    const credentials: BridgeCredentials = {
      login: 12345678,
      password: "super-secret",
      server: "Exness-MT5Real8",
    };
    const rows = strict("BUY", 2600);
    rows.push({
      time: rows[rows.length - 1]!.time + M15_SECONDS,
      open: rows[rows.length - 1]!.close,
      high: rows[rows.length - 1]!.close,
      low: rows[rows.length - 1]!.close,
      close: rows[rows.length - 1]!.close,
    });
    // Send them newest-first, like the Ubuntu bridge may do.
    const payload = [...rows].reverse();

    const seen: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        seen.push(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, candles: payload }),
        } as unknown as Response;
      }),
    );

    const result = await fetchLiveCandles(credentials, "XAUUSDm", "15m");

    expect(seen).toHaveLength(1);
    expect(Number(seen[0]!["count"])).toBeGreaterThanOrEqual(250);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The forming bar is dropped and the rest are oldest-first.
    expect(result.candles).toHaveLength(rows.length - 1);
    expect(result.candles[0]!.time).toBeLessThan(result.candles[result.candles.length - 1]!.time);
  });
});
