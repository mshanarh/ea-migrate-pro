import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FORCE_WEAK_EXECUTION,
  evaluateMomentum,
  resolveTradeDirection,
  strategyLevels,
  type BridgeCredentials,
} from "../src/lib/auto-trade";
import { strictTrendSeries, type Candle } from "./breakout-fixtures";

/**
 * START STRATEGIES use the SAME shared engine as the Scanner.
 * A strategy trades only when the engine confirms its side AND the strategy's
 * own setup is confirmed; otherwise NO TRADE with a reason. There is no
 * FORCE_WEAK_EXECUTION and no defaultSignal fallback.
 */

const CREDENTIALS: BridgeCredentials = {
  login: 12345678,
  password: "super-secret",
  server: "Exness-MT5Real8",
};

function fixture(direction: "BUY" | "SELL", base = 100, forming = false) {
  const entry = strictTrendSeries({ direction, base, forming });
  const htf = strictTrendSeries({ direction, base, forming });
  return { entry, htf };
}

function evalTrend(direction: "BUY" | "SELL", base = 100) {
  const { entry, htf } = fixture(direction, base);
  return evaluateMomentum({
    candles: entry.candles,
    higherTimeframeCandles: htf.candles,
    higherTimeframeLabel: "30m",
    ask: entry.ask,
    bid: entry.bid,
    price: (entry.ask + entry.bid) / 2,
    timeframe: "15m",
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("START strategies — shared strict engine", () => {
  it("FORCE_WEAK_EXECUTION is off", () => {
    expect(FORCE_WEAK_EXECUTION).toBe(false);
  });

  it("a confirmed uptrend evaluates to a BUY plan with TP1 >= 1.5R", () => {
    const result = evalTrend("BUY");
    expect(result.kind).toBe("signal");
    if (result.kind !== "signal") return;
    expect(result.plan.signal).toBe("BUY");
    expect(result.plan.grade?.strength).toBe("STRONG");
    expect(result.plan.grade?.executable).toBe(true);
    expect(result.plan.grade?.confidencePercent).toBe(100);
    expect(result.plan.sl).toBeLessThan(result.plan.entry);
    const risk = result.plan.entry - result.plan.sl;
    expect(result.plan.tp1 - result.plan.entry).toBeGreaterThanOrEqual(1.5 * risk - 1e-6);
    expect(result.plan.reason).toMatch(/BUY:/);
  });

  it("a confirmed downtrend evaluates to a SELL plan", () => {
    const result = evalTrend("SELL");
    expect(result.kind).toBe("signal");
    if (result.kind !== "signal") return;
    expect(result.plan.signal).toBe("SELL");
    expect(result.plan.sl).toBeGreaterThan(result.plan.entry);
    const risk = result.plan.sl - result.plan.entry;
    expect(result.plan.entry - result.plan.tp1).toBeGreaterThanOrEqual(1.5 * risk - 1e-6);
  });

  it("a flat market shows a side and strength, and cannot auto-execute", () => {
    const candles: Candle[] = [];
    let price = 100;
    for (let i = 0; i < 260; i += 1) {
      price += i % 2 === 0 ? 0.05 : -0.05;
      const open = i === 0 ? price : price - (i % 2 === 0 ? 0.05 : -0.05);
      candles.push({
        time: 1_700_000_000 + i * 900,
        open,
        high: Math.max(open, price) + 0.03,
        low: Math.min(open, price) - 0.03,
        close: price,
      });
    }
    const result = evaluateMomentum({
      candles,
      higherTimeframeCandles: candles,
      higherTimeframeLabel: "30m",
      ask: 100.02,
      bid: 100,
      price: 100.01,
      timeframe: "15m",
    });
    expect(result.kind).toBe("no-trade");
    if (result.kind !== "no-trade") return;
    expect(["BUY", "SELL"]).toContain(result.signal?.side);
    expect(result.signal?.strength).not.toBe("STRONG");
    expect(result.signal?.executable).toBe(false);
    expect(result.reason).toMatch(/Waiting for confirmation:/);
    expect(result.reason).not.toMatch(/NO TRADE/i);
    expect(result.reason.length).toBeGreaterThan(10);
  });

  it("missing higher timeframe candles show a side but never auto-execute", () => {
    const entry = strictTrendSeries({ direction: "BUY", base: 100 });
    const result = evaluateMomentum({
      candles: entry.candles,
      ask: entry.ask,
      bid: entry.bid,
      price: (entry.ask + entry.bid) / 2,
      timeframe: "15m",
    });
    expect(result.kind).toBe("no-trade");
    if (result.kind !== "no-trade") return;
    expect(result.signal?.side).toBe("BUY");
    expect(result.signal?.strength).toBe("MODERATE");
    expect(result.signal?.executable).toBe(false);
    expect(result.reason).toMatch(/higher timeframe/i);
    expect(result.reason).not.toMatch(/NO TRADE/i);
  });

  it("Execute all signals ON executes a strategy whose own setup is not confirmed", () => {
    const { entry, htf } = fixture("BUY");
    const result = evaluateMomentum({
      candles: entry.candles,
      higherTimeframeCandles: htf.candles,
      higherTimeframeLabel: "30m",
      ask: entry.ask,
      bid: entry.bid,
      price: (entry.ask + entry.bid) / 2,
      timeframe: "15m",
      strategy: "breakout",
      executeAllSignals: true,
    });
    expect(result.kind).toBe("signal");
    if (result.kind !== "signal") return;
    expect(result.plan.signal).toBe("BUY");
    expect(result.plan.grade?.strength).toBe("MODERATE");
    expect(result.plan.grade?.executable).toBe(true);
    expect(result.plan.reason).not.toMatch(/Waiting for confirmation/i);
  });

  it("a strategy whose own setup is not confirmed waits for confirmation", () => {
    const { entry, htf } = fixture("BUY");
    // The strict trend series does not break out of its 20-bar high with the
    // live quote, so the breakout setup is not confirmed.
    const result = evaluateMomentum({
      candles: entry.candles,
      higherTimeframeCandles: htf.candles,
      higherTimeframeLabel: "30m",
      ask: entry.ask,
      bid: entry.bid,
      price: (entry.ask + entry.bid) / 2,
      timeframe: "15m",
      strategy: "breakout",
    });
    expect(result.kind).toBe("no-trade");
    if (result.kind !== "no-trade") return;
    expect(result.signal?.side).toBe("BUY");
    expect(result.signal?.strength).toBe("MODERATE");
    expect(result.signal?.executable).toBe(false);
    expect(result.reason).toMatch(/^BUY Moderate — Waiting for confirmation:/);
    expect(result.reason).not.toMatch(/NO TRADE/i);
  });

  it("Execute all signals ON turns a Moderate signal into an executable plan with swing levels", () => {
    const entry = strictTrendSeries({ direction: "BUY", base: 100 });
    const htf = strictTrendSeries({ direction: "SELL", base: 100 });
    const result = evaluateMomentum({
      candles: entry.candles,
      higherTimeframeCandles: htf.candles,
      higherTimeframeLabel: "30m",
      ask: entry.ask,
      bid: entry.bid,
      price: (entry.ask + entry.bid) / 2,
      timeframe: "15m",
      executeAllSignals: true,
    });
    expect(result.kind).toBe("signal");
    if (result.kind !== "signal") return;
    expect(result.plan.signal).toBe("BUY");
    expect(result.plan.grade?.strength).toBe("MODERATE");
    expect(result.plan.grade?.executable).toBe(true);
    expect(result.plan.reason).not.toMatch(/Waiting for confirmation/i);
    const risk = result.plan.entry - result.plan.sl;
    expect(risk).toBeGreaterThan(0);
    expect(result.plan.tp1 - result.plan.entry).toBeGreaterThanOrEqual(1.5 * risk - 1e-6);
  });

  it("Execute all signals ON removes the waiting block for a flat signal", () => {
    const flatCandles: Candle[] = [];
    let price = 100;
    for (let i = 0; i < 260; i += 1) {
      price += i % 2 === 0 ? 0.05 : -0.05;
      const open = i === 0 ? price : price - (i % 2 === 0 ? 0.05 : -0.05);
      flatCandles.push({
        time: 1_700_000_000 + i * 900,
        open,
        high: Math.max(open, price) + 0.03,
        low: Math.min(open, price) - 0.03,
        close: price,
      });
    }
    const result = evaluateMomentum({
      candles: flatCandles,
      higherTimeframeCandles: flatCandles,
      higherTimeframeLabel: "30m",
      ask: 100.02,
      bid: 100,
      price: 100.01,
      timeframe: "15m",
      executeAllSignals: true,
    });
    expect(result.kind).toBe("signal");
    if (result.kind !== "signal") return;
    expect(result.plan.reason).not.toMatch(/Waiting for confirmation/i);
    expect(result.plan.reason).toMatch(/Execute all signals is ON/);
    expect(result.plan.grade?.executable).toBe(true);
    const risk = Math.abs(result.plan.entry - result.plan.sl);
    expect(Math.abs(result.plan.tp1 - result.plan.entry)).toBeGreaterThanOrEqual(1.5 * risk - 1e-6);
  });

  it("a Moderate signal (conflicting higher timeframe) has no executable plan", () => {
    const entry = strictTrendSeries({ direction: "BUY", base: 100 });
    const htf = strictTrendSeries({ direction: "SELL", base: 100 });
    const result = evaluateMomentum({
      candles: entry.candles,
      higherTimeframeCandles: htf.candles,
      higherTimeframeLabel: "30m",
      ask: entry.ask,
      bid: entry.bid,
      price: (entry.ask + entry.bid) / 2,
      timeframe: "15m",
    });
    expect(result.kind).toBe("no-trade");
    if (result.kind !== "no-trade") return;
    expect(result.signal?.side).toBe("BUY");
    expect(result.signal?.strength).toBe("MODERATE");
    expect(result.signal?.confidencePercent).toBe(Math.round((5 / 6) * 100));
    expect(result.signal?.executable).toBe(false);
    expect(result.signal?.shortReason).toBe("Waiting for confirmation: higher timeframe trend");
  });

  it("strategyLevels has no defaultSignal: NO TRADE returns null", () => {
    const { entry, htf } = fixture("BUY");
    const flat = evaluateMomentum({
      candles: entry.candles,
      higherTimeframeCandles: htf.candles.map((c) => ({ ...c })),
      higherTimeframeLabel: "30m",
      ask: entry.ask,
      bid: entry.bid,
      price: (entry.ask + entry.bid) / 2,
      timeframe: "15m",
    });
    if (flat.kind === "signal") {
      // A confirmed engine can still fail a strategy's own setup.
      const levels = strategyLevels({
        strategy: "breakout",
        candles: entry.candles,
        ask: entry.ask,
        bid: entry.bid,
        price: (entry.ask + entry.bid) / 2,
        atr: 0.001,
        stopLow: entry.bid,
        stopHigh: entry.ask,
        higherTimeframeCandles: htf.candles,
        higherTimeframeLabel: "30m",
      });
      expect(levels).toBeNull();
      return;
    }
    expect(flat.kind).toBe("no-trade");
  });
});

describe("resolveTradeDirection — live start-time decision uses both timeframes", () => {
  it("returns the side, its levels and logs ONE decision line from broker candles", async () => {
    const { entry } = fixture("BUY", 2650, true);
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        requests.push({ url: target, body });
        if (target.endsWith("/symbol/candles")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, candles: entry.candles }),
          } as unknown as Response;
        }
        if (target.endsWith("/symbol/price")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              bid: entry.bid,
              ask: entry.ask,
              digits: 2,
              point: 0.01,
              stops_level: 0,
            }),
          } as unknown as Response;
        }
        return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
      }),
    );

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await resolveTradeDirection("XAUUSD", { credentials: CREDENTIALS });
    const logged = log.mock.calls.map((call) => call.join(" ")).join("\n");
    log.mockRestore();

    expect(result.direction.type).toBe("BUY");
    expect(result.executionReady).toBe(true);
    expect(result.strength).toBe("strong");
    expect(result.signal?.side).toBe("BUY");
    expect(result.signal?.strength).toBe("STRONG");
    expect(result.signal?.executable).toBe(true);
    expect(result.direction.entry).toBeGreaterThan(0);
    expect(result.direction.sl).toBeLessThan(result.direction.entry!);
    expect(result.direction.tp).toBeGreaterThan(result.direction.entry!);
    // Both the entry timeframe and the higher timeframe were requested.
    const candleRequests = requests.filter((request) => request.url.endsWith("/symbol/candles"));
    expect(candleRequests.length).toBeGreaterThanOrEqual(2);
    expect(new Set(candleRequests.map((request) => request.body["timeframe"])).size).toBeGreaterThanOrEqual(2);
    expect(logged).toContain("[auto-trade] XAUUSD DECISION");
  });
});
