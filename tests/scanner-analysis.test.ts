import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeScannerChart, type ScannerCandle } from "../src/lib/scanner-analysis";
import { fetchLiveCandles, type BridgeCredentials } from "../src/lib/auto-trade";

/**
 * SCANNER ANALYSIS — the side must come from the candles, never be hardcoded.
 *
 * These tests use real-shaped OHLC candles for an uptrend, a downtrend and a
 * flat market, plus the exact failure cases reported from the Ubuntu bridge:
 * newest-first rows, duplicate timestamps, a still-forming last bar and a
 * quote whose mid price must drive the analysis.
 */

const BASE_TIME = 1_700_000_000;
const M15_SECONDS = 15 * 60;

function trendCandles(direction: "up" | "down", start: number, bars: number, stepPct: number): ScannerCandle[] {
  const candles: ScannerCandle[] = [];
  let price = start;
  for (let i = 0; i < bars; i += 1) {
    const open = price;
    price = price * (1 + (direction === "up" ? stepPct : -stepPct));
    const close = price;
    candles.push({
      time: BASE_TIME + i * M15_SECONDS,
      open,
      high: Math.max(open, close) * 1.0006,
      low: Math.min(open, close) * 0.9994,
      close,
    });
  }
  return candles;
}

function flatCandles(bars: number): ScannerCandle[] {
  const candles: ScannerCandle[] = [];
  let high = true;
  for (let i = 0; i < bars; i += 1) {
    const open = 100;
    const close = high ? 100.1 : 99.9;
    high = !high;
    candles.push({
      time: BASE_TIME + i * M15_SECONDS,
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

describe("Scanner analysis reads the trend from the candles", () => {
  it("an uptrend series returns BUY (never SELL by default)", () => {
    const candles = trendCandles("up", 2600, 300, 0.003);
    const lastClose = candles[candles.length - 1]!.close;
    const result = analyzeScannerChart({
      symbol: "XAUUSDm",
      timeframe: "M15",
      candles,
      bid: lastClose - 0.5,
      ask: lastClose + 0.5,
      digits: 3,
    });

    expect(result.direction).toBe("BUY");
    expect(result.bullScore).toBeGreaterThan(result.bearScore);
    expect(result.ema50).not.toBeNull();
    expect(result.ema200).not.toBeNull();
    expect(result.ema50!).toBeGreaterThan(result.ema200!);
    expect(result.entry).not.toBeNull();
    expect(result.stopLoss!).toBeLessThan(result.entry!);
    expect(result.takeProfit1!).toBeGreaterThan(result.entry!);
  });

  it("a downtrend series returns SELL", () => {
    const candles = trendCandles("down", 1.2, 300, 0.003);
    const lastClose = candles[candles.length - 1]!.close;
    const result = analyzeScannerChart({
      symbol: "EURUSD",
      timeframe: "H1",
      candles,
      bid: lastClose - 0.0002,
      ask: lastClose + 0.0002,
      digits: 5,
    });

    expect(result.direction).toBe("SELL");
    expect(result.bearScore).toBeGreaterThan(result.bullScore);
    expect(result.ema50!).toBeLessThan(result.ema200!);
    expect(result.stopLoss!).toBeGreaterThan(result.entry!);
    expect(result.takeProfit1!).toBeLessThan(result.entry!);
  });

  it("a flat mixed market still returns BUY or SELL with Low confidence and full levels", () => {
    const result = analyzeScannerChart({
      symbol: "EURUSD",
      timeframe: "M15",
      candles: flatCandles(300),
      bid: 99.99,
      ask: 100.01,
      digits: 2,
    });

    expect(["BUY", "SELL"]).toContain(result.direction);
    expect(result.confidence).toBe("low");
    expect(result.confidencePercent).toBeLessThan(60);
    expect(result.entry).not.toBeNull();
    expect(result.stopLoss).not.toBeNull();
    expect(result.takeProfit1).not.toBeNull();
    expect(result.takeProfit2).not.toBeNull();
    expect(result.summary).not.toMatch(/NO TRADE/i);
    expect(result.summary.startsWith(result.direction)).toBe(true);
  });

  it("uses weighted factors with trend highest and always returns levels", () => {
    const candles = trendCandles("up", 2600, 300, 0.003);
    const lastClose = candles[candles.length - 1]!.close;
    const result = analyzeScannerChart({
      symbol: "XAUUSDm",
      timeframe: "M15",
      candles,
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
    expect(result.entry).not.toBeNull();
    expect(result.stopLoss).not.toBeNull();
    expect(result.takeProfit1).not.toBeNull();
    expect(result.takeProfit2).not.toBeNull();
  });

  it("newest-first rows, duplicate timestamps and a forming bar still read BUY for an uptrend", () => {
    const completed = trendCandles("up", 2600, 260, 0.003);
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
      bid: 99,
      ask: 101,
      digits: 2,
    });

    expect(result.price).toBe(100);
  });

  it("does not drop a second bar when the caller already removed the forming candle", () => {
    const completed = trendCandles("up", 2600, 300, 0.003);
    const result = analyzeScannerChart({
      symbol: "XAUUSDm",
      timeframe: "M15",
      candles: completed,
      candlesAreCompleted: true,
      bid: completed[completed.length - 1]!.close - 0.5,
      ask: completed[completed.length - 1]!.close + 0.5,
      digits: 3,
    });

    expect(result.candleCount).toBe(300);
    expect(result.direction).toBe("BUY");
    expect(result.why.trend).toContain("UP");
    expect(result.why.bullScore).toBeGreaterThan(result.why.bearScore);
  });

  it("exposes the debug facts used by the collapsed line under the result", () => {
    const result = analyzeScannerChart({
      symbol: "EURUSD",
      timeframe: "M15",
      candles: trendCandles("up", 1.1, 300, 0.002),
      bid: 1.9,
      ask: 1.9002,
      digits: 5,
    });

    expect(result.candleCount).toBe(299);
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
    const rows = trendCandles("up", 2600, 300, 0.002);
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
