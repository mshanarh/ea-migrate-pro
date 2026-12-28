import { describe, expect, it } from "vitest";
import { decideTrade, type EngineCandle } from "../src/lib/decision-engine";
import {
  MAX_BATCH_RISK_PERCENT,
  MAX_OPEN_POSITIONS_PER_SYMBOL,
  checkRiskGuard,
  hasRealStops,
} from "../src/lib/risk-guard";
import { evaluateMomentum } from "../src/lib/auto-trade";
import { analyzeScannerChart } from "../src/lib/scanner-analysis";

const BASE_TIME = 1_700_000_000;
const BAR = 900;

/** Steady trend bars: up moves are `up` and pullbacks `down`, ending on `endUp`. */
function trendSeries(input: {
  direction: "up" | "down";
  bars?: number;
  start?: number;
  up?: number;
  down?: number;
  endUp?: boolean;
  pad?: number;
}): EngineCandle[] {
  const bars = input.bars ?? 260;
  const start = input.start ?? 100;
  const up = input.up ?? 0.1;
  const down = input.down ?? 0.05;
  const pad = input.pad ?? 0.03;
  const sign = input.direction === "up" ? 1 : -1;
  const closes: number[] = [];
  let price = start;
  for (let i = 0; i < bars; i += 1) {
    const last = i === bars - 1;
    const isUpBar = last && input.endUp !== undefined ? input.endUp : i % 2 === 0;
    price += isUpBar ? up : -down;
    closes.push(Number(price.toFixed(5)));
  }
  return closes.map((close, i) => {
    const open = i === 0 ? close : closes[i - 1]!;
    // Push the real direction so the last bar's close/open agree with the trend.
    const lastBar = i === bars - 1;
    let barOpen = open;
    let barClose = close;
    if (lastBar && sign > 0 && input.endUp !== false) {
      barOpen = Number((close - up * 0.6).toFixed(5));
      barClose = close;
    } else if (lastBar && sign < 0 && input.endUp !== false) {
      barOpen = Number((close + up * 0.6).toFixed(5));
      barClose = close;
    }
    return {
      time: BASE_TIME + i * BAR,
      open: barOpen,
      high: Number((Math.max(barOpen, barClose) + pad).toFixed(5)),
      low: Number((Math.min(barOpen, barClose) - pad).toFixed(5)),
      close: barClose,
    };
  });
}

/** A higher-timeframe series that is clearly bullish or bearish. */
function htfSeries(direction: "up" | "down", bars = 260): EngineCandle[] {
  const closes: number[] = [];
  let price = direction === "up" ? 100 : 130;
  for (let i = 0; i < bars; i += 1) {
    price += direction === "up" ? 0.05 : -0.05;
    closes.push(Number(price.toFixed(5)));
  }
  return closes.map((close, i) => {
    const open = i === 0 ? close : closes[i - 1]!;
    return {
      time: BASE_TIME + i * 3600,
      open,
      high: Number((Math.max(open, close) + 0.02).toFixed(5)),
      low: Number((Math.min(open, close) - 0.02).toFixed(5)),
      close,
    };
  });
}

function choppySeries(bars = 260): EngineCandle[] {
  const closes: number[] = [];
  let price = 100;
  for (let i = 0; i < bars; i += 1) {
    price += i % 2 === 0 ? 0.05 : -0.05;
    closes.push(Number(price.toFixed(5)));
  }
  return closes.map((close, i) => {
    const open = i === 0 ? close : closes[i - 1]!;
    return {
      time: BASE_TIME + i * BAR,
      open,
      high: Number((Math.max(open, close) + 0.03).toFixed(5)),
      low: Number((Math.min(open, close) - 0.03).toFixed(5)),
      close,
    };
  });
}

function livePrices(candles: EngineCandle[]): { bid: number; ask: number; mid: number } {
  const last = candles[candles.length - 1]!;
  const spread = 0.01;
  const mid = Number((last.close + 0.001).toFixed(5));
  return { bid: Number((mid - spread / 2).toFixed(5)), ask: Number((mid + spread / 2).toFixed(5)), mid };
}

describe("shared decision engine — strict rules", () => {
  it("uptrend with a bullish higher timeframe returns BUY with SL beyond the swing low and TP1 >= 1.5R", () => {
    const candles = trendSeries({ direction: "up" });
    const { bid, ask } = livePrices(candles);
    const result = decideTrade({
      symbol: "TEST",
      timeframe: "15m",
      candles,
      higherTimeframeCandles: htfSeries("up"),
      higherTimeframeLabel: "30m",
      bid,
      ask,
      digits: 3,
    });

    expect(result.verdict).toBe("BUY");
    expect(result.entry).not.toBeNull();
    expect(result.stopLoss!).toBeLessThan(result.entry!);
    expect(result.takeProfit1!).toBeGreaterThan(result.entry!);
    const risk = result.entry! - result.stopLoss!;
    expect(result.takeProfit1! - result.entry!).toBeGreaterThanOrEqual(1.5 * risk - 1e-6);
    expect(result.reasons.join(" ")).toContain("higher highs and higher lows");
  });

  it("downtrend with a bearish higher timeframe returns SELL", () => {
    const candles = trendSeries({ direction: "down", start: 130, up: 0.045, down: 0.065, endUp: false });
    const { bid, ask } = livePrices(candles);
    const result = decideTrade({
      symbol: "TEST",
      timeframe: "15m",
      candles,
      higherTimeframeCandles: htfSeries("down"),
      higherTimeframeLabel: "30m",
      bid,
      ask,
      digits: 3,
    });

    expect(result.verdict).toBe("SELL");
    expect(result.stopLoss!).toBeGreaterThan(result.entry!);
    expect(result.takeProfit1!).toBeLessThan(result.entry!);
    const risk = result.stopLoss! - result.entry!;
    expect(result.entry! - result.takeProfit1!).toBeGreaterThanOrEqual(1.5 * risk - 1e-6);
  });

  it("flat or choppy market still shows a side with a waiting reason, and execution stays blocked", () => {
    const candles = choppySeries();
    const { bid, ask } = livePrices(candles);
    const result = decideTrade({
      symbol: "TEST",
      timeframe: "15m",
      candles,
      higherTimeframeCandles: htfSeries("up"),
      higherTimeframeLabel: "30m",
      bid,
      ask,
      digits: 3,
    });

    expect(result.verdict).toBe("NO_TRADE");
    expect(["BUY", "SELL"]).toContain(result.side);
    expect(result.strength).not.toBe("STRONG");
    expect(result.executable).toBe(false);
    expect(result.shortReason).toMatch(/^Waiting for confirmation:/);
    expect(result.summary).toMatch(/^(BUY|SELL) (Moderate|Weak) — Waiting for confirmation:/);
    expect(result.summary).not.toMatch(/NO TRADE/i);
    expect(result.reasons.length).toBeGreaterThan(0);
    expect(result.reasons.join(" ")).toMatch(/higher highs|lower highs|no clean/i);
  });

  it("conflicting timeframes show the stronger side as Moderate and block execution", () => {
    const candles = trendSeries({ direction: "up" });
    const { bid, ask } = livePrices(candles);
    const result = decideTrade({
      symbol: "TEST",
      timeframe: "15m",
      candles,
      higherTimeframeCandles: htfSeries("down"),
      higherTimeframeLabel: "30m",
      bid,
      ask,
      digits: 3,
    });

    expect(result.verdict).toBe("NO_TRADE");
    expect(result.side).toBe("BUY");
    expect(result.strength).toBe("MODERATE");
    expect(result.executable).toBe(false);
    expect(result.shortReason).toMatch(/^Waiting for confirmation: higher timeframe trend/);
    expect(result.reasons.join(" ")).toMatch(/higher timeframe/i);
  });

  it("overextended price (more than 1.5 ATR from EMA20) is Moderate and not executable", () => {
    const candles = trendSeries({ direction: "up" });
    const last = candles[candles.length - 1]!;
    const farMid = Number((last.close * 1.08).toFixed(5));
    const result = decideTrade({
      symbol: "TEST",
      timeframe: "15m",
      candles,
      higherTimeframeCandles: htfSeries("up"),
      higherTimeframeLabel: "30m",
      bid: Number((farMid - 0.005).toFixed(5)),
      ask: Number((farMid + 0.005).toFixed(5)),
      digits: 3,
    });

    expect(result.verdict).toBe("NO_TRADE");
    expect(result.side).toBe("BUY");
    expect(result.strength).toBe("MODERATE");
    expect(result.executable).toBe(false);
    expect(result.shortReason).toMatch(/^Waiting for confirmation: price too far from EMA20/);
    expect(result.reasons.join(" ")).toMatch(/overextended|1\.5 ATR/);
  });

  it("the Scanner returns the same verdict as the shared engine", () => {
    const candles = trendSeries({ direction: "up" });
    const { bid, ask } = livePrices(candles);
    const analysis = analyzeScannerChart({
      symbol: "TEST",
      timeframe: "M15",
      candles,
      higherTimeframeCandles: trendSeries({ direction: "up", start: 90, up: 0.05, down: 0.03 }),
      bid,
      ask,
      digits: 3,
      candlesAreCompleted: true,
    });
    expect(analysis.direction).toBe("BUY");
    expect(analysis.executable).toBe(true);
    expect(analysis.strength).toBe("STRONG");
    expect(analysis.confidencePercent).toBe(100);
    expect(analysis.rulesPassed).toBe(6);
    expect(analysis.rulesTotal).toBe(6);
    expect(analysis.shortReason).toBeNull();
    expect(analysis.tieBreaker).toBeNull();
    expect(analysis.reasons.length).toBeGreaterThan(0);
  });

  it("START evaluation uses the shared rules — flat market shows a side and waits", () => {
    const candles = choppySeries().map((c) => ({ ...c, volume: 1000 }));
    const { bid, ask } = livePrices(candles);
    const evaluation = evaluateMomentum({
      candles,
      bid,
      ask,
      higherTimeframeCandles: htfSeries("up").map((c) => ({ ...c, volume: 1000 })),
      higherTimeframeLabel: "30m",
    });
    expect(evaluation.kind).toBe("no-trade");
    if (evaluation.kind !== "no-trade") return;
    expect(["BUY", "SELL"]).toContain(evaluation.signal?.side);
    expect(evaluation.signal?.strength).not.toBe("STRONG");
    expect(evaluation.signal?.executable).toBe(false);
    expect(evaluation.reason).toMatch(/Waiting for confirmation:/);
    expect(evaluation.reason).not.toMatch(/NO TRADE/i);
  });
});

describe("risk guard — blocks oversized batches before every order", () => {
  it("allows a batch within 5% balance risk and 50% free margin", () => {
    const verdict = checkRiskGuard({
      balance: 10_000,
      equity: 10_000,
      freeMargin: 9_000,
      totalSlRisk: 400,
      requiredMargin: 2_000,
      openPositionsOnSymbol: 0,
      orders: 2,
    });
    expect(verdict.allowed).toBe(true);
  });

  it("blocks a batch whose total SL risk is more than 5% of the balance", () => {
    const verdict = checkRiskGuard({
      balance: 10_000,
      equity: 10_000,
      freeMargin: 9_000,
      totalSlRisk: 10_000 * (MAX_BATCH_RISK_PERCENT / 100) + 1,
      requiredMargin: 0,
      openPositionsOnSymbol: 0,
      orders: 1,
    });
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.reason).toMatch(/^Blocked:/);
      expect(verdict.reason).toMatch(/5% of balance/);
    }
  });

  it("blocks when free margin after the order would be below 50% of equity", () => {
    const verdict = checkRiskGuard({
      balance: 10_000,
      equity: 10_000,
      freeMargin: 6_000,
      totalSlRisk: 100,
      requiredMargin: 2_000,
      openPositionsOnSymbol: 0,
      orders: 1,
    });
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.reason).toMatch(/^Blocked: free margin too low/);
      expect(verdict.reason).toMatch(/50% of equity/);
    }
  });

  it("blocks more than 2 open positions per symbol", () => {
    const verdict = checkRiskGuard({
      balance: 10_000,
      equity: 10_000,
      freeMargin: 9_000,
      totalSlRisk: 100,
      requiredMargin: 100,
      openPositionsOnSymbol: MAX_OPEN_POSITIONS_PER_SYMBOL - 1,
      orders: 2,
    });
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.reason).toMatch(/^Blocked:/);
      expect(verdict.reason).toMatch(/max 2 open positions per symbol/i);
    }
  });

  it("requires a real SL and TP on the correct side of entry", () => {
    expect(hasRealStops({ side: "BUY", entry: 100, stopLoss: 98, takeProfit: 103 }).ok).toBe(true);
    expect(hasRealStops({ side: "SELL", entry: 100, stopLoss: 102, takeProfit: 97 }).ok).toBe(true);
    expect(hasRealStops({ side: "BUY", entry: 100, stopLoss: 102, takeProfit: 103 }).ok).toBe(false);
    expect(hasRealStops({ side: "SELL", entry: 100, stopLoss: 98, takeProfit: 103 }).ok).toBe(false);
    expect(hasRealStops({ side: "BUY", entry: 100, stopLoss: 0, takeProfit: 103 }).ok).toBe(false);
    expect(hasRealStops({ side: "BUY", entry: 100, stopLoss: 98, takeProfit: 0 }).ok).toBe(false);
  });
});
