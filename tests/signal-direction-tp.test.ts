import { afterEach, describe, expect, it, vi } from "vitest";
import {
  executeAnalysedSignal,
  reanchorSignalStops,
  strategyLevels,
  type BridgeCredentials,
} from "../src/lib/auto-trade";
import { analyzeScannerChart, type ScannerCandle } from "../src/lib/scanner-analysis";
import { hasRealStops } from "../src/lib/risk-guard";
import { strictTrendSeries } from "./breakout-fixtures";

const CREDENTIALS: BridgeCredentials = {
  login: 12345678,
  password: "secret",
  server: "Exness-MT5Real8",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Stub the bridge quote, account and order endpoints. Returns captured order bodies. */
function stubExecutionBridge(input: {
  symbol: string;
  bid: number;
  ask: number;
  digits: number;
  point?: number;
  stopsLevel?: number;
}) {
  const orders: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const reply = (payload: Record<string, unknown>) =>
        ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;
      if (target.endsWith("/symbol/price")) {
        return reply({
          success: true,
          symbol: input.symbol,
          bid: input.bid,
          ask: input.ask,
          digits: input.digits,
          point: input.point ?? 10 ** -input.digits,
          stops_level: input.stopsLevel ?? 0,
        });
      }
      if (target.endsWith("/account/verify")) {
        return reply({
          success: true,
          account: { balance: 10_000, equity: 10_000, margin_free: 10_000, leverage: 100 },
        });
      }
      if (target.endsWith("/trade/execute")) {
        orders.push(body);
        return reply({
          success: true,
          retcode: 10009,
          order: 1000 + orders.length,
          price: body["action"] === "BUY" ? input.ask : input.bid,
        });
      }
      return reply({});
    }),
  );
  return orders;
}

function scannerCandles(direction: "BUY" | "SELL", base: number): ScannerCandle[] {
  return strictTrendSeries({ direction, base }).candles as ScannerCandle[];
}

describe("Scanner TP/SL calculation", () => {
  it("places BUY TP above entry and SL below entry, rounded to digits and outside the minimum stop distance", () => {
    const candles = scannerCandles("BUY", 2600);
    const lastClose = candles[candles.length - 1]!.close;
    const result = analyzeScannerChart({
      symbol: "XAUUSDm",
      timeframe: "M15",
      candles,
      higherTimeframeCandles: candles,
      candlesAreCompleted: true,
      bid: lastClose - 0.3,
      ask: lastClose + 0.3,
      digits: 2,
      minStopDistance: 0.5,
    });

    expect(result.direction).toBe("BUY");
    expect(result.executable).toBe(true);
    expect(result.shortReason).toBeNull();
    const entry = result.entry!;
    const sl = result.stopLoss!;
    const tp = result.takeProfit1!;
    expect(sl).toBeLessThan(entry);
    expect(tp).toBeGreaterThan(entry);
    expect(entry - sl).toBeGreaterThanOrEqual(0.5);
    expect(tp - entry).toBeGreaterThanOrEqual(0.5);
    expect(tp - entry).toBeGreaterThanOrEqual(1.5 * (entry - sl) - 1e-6);
    expect(hasRealStops({ side: "BUY", entry, stopLoss: sl, takeProfit: tp }).ok).toBe(true);
    for (const value of [entry, sl, tp]) {
      expect(Number(value.toFixed(2))).toBe(value);
    }
  });

  it("places SELL TP below entry and SL above entry, rounded to digits and outside the minimum stop distance", () => {
    const candles = scannerCandles("SELL", 2600);
    const lastClose = candles[candles.length - 1]!.close;
    const result = analyzeScannerChart({
      symbol: "XAUUSDm",
      timeframe: "M15",
      candles,
      higherTimeframeCandles: candles,
      candlesAreCompleted: true,
      bid: lastClose - 0.3,
      ask: lastClose + 0.3,
      digits: 2,
      minStopDistance: 0.5,
    });

    expect(result.direction).toBe("SELL");
    expect(result.executable).toBe(true);
    expect(result.shortReason).toBeNull();
    const entry = result.entry!;
    const sl = result.stopLoss!;
    const tp = result.takeProfit1!;
    expect(sl).toBeGreaterThan(entry);
    expect(tp).toBeLessThan(entry);
    expect(sl - entry).toBeGreaterThanOrEqual(0.5);
    expect(entry - tp).toBeGreaterThanOrEqual(0.5);
    expect(entry - tp).toBeGreaterThanOrEqual(1.5 * (sl - entry) - 1e-6);
    expect(hasRealStops({ side: "SELL", entry, stopLoss: sl, takeProfit: tp }).ok).toBe(true);
    for (const value of [entry, sl, tp]) {
      expect(Number(value.toFixed(2))).toBe(value);
    }
  });
});

describe("live quote stop re-anchoring", () => {
  it("keeps BUY stops on the correct sides after price moves and respects the minimum distance", () => {
    const anchored = reanchorSignalStops({
      direction: "BUY",
      analysisEntry: 100,
      liveBid: 101.2,
      liveAsk: 101.22,
      stopLoss: 99,
      takeProfit: 101.5,
      digits: 2,
      minDistance: 0.5,
    });
    expect(anchored.ok).toBe(true);
    if (!anchored.ok) return;
    expect(anchored.stopLoss).toBeLessThan(101.2);
    expect(anchored.takeProfit).toBeGreaterThan(101.22);
    expect(101.2 - anchored.stopLoss).toBeGreaterThanOrEqual(0.5);
    expect(anchored.takeProfit - 101.22).toBeGreaterThanOrEqual(0.5);
    expect(
      hasRealStops({
        side: "BUY",
        entry: 101.22,
        stopLoss: anchored.stopLoss,
        takeProfit: anchored.takeProfit,
      }).ok,
    ).toBe(true);
  });

  it("keeps SELL stops on the correct sides after price moves and respects the minimum distance", () => {
    const anchored = reanchorSignalStops({
      direction: "SELL",
      analysisEntry: 100,
      liveBid: 98.8,
      liveAsk: 98.82,
      stopLoss: 101,
      takeProfit: 98.5,
      digits: 2,
      minDistance: 0.5,
    });
    expect(anchored.ok).toBe(true);
    if (!anchored.ok) return;
    expect(anchored.stopLoss).toBeGreaterThan(98.82);
    expect(anchored.takeProfit).toBeLessThan(98.8);
    expect(anchored.stopLoss - 98.82).toBeGreaterThanOrEqual(0.5);
    expect(98.8 - anchored.takeProfit).toBeGreaterThanOrEqual(0.5);
    expect(
      hasRealStops({
        side: "SELL",
        entry: 98.8,
        stopLoss: anchored.stopLoss,
        takeProfit: anchored.takeProfit,
      }).ok,
    ).toBe(true);
  });
});

describe("displayed side equals executed side with real SL/TP", () => {
  it("BUY Scanner plan reaches MT5 as BUY with TP above and SL below the live entry", async () => {
    const orders = stubExecutionBridge({
      symbol: "XAUUSDm",
      bid: 2650.4,
      ask: 2650.6,
      digits: 2,
      stopsLevel: 20,
    });
    const reply = await executeAnalysedSignal({
      credentials: CREDENTIALS,
      symbol: "XAUUSDm",
      direction: "BUY",
      analysisEntry: 2648,
      lotSize: 0.1,
      trades: 1,
      stopLoss: 2646,
      takeProfit: 2651,
    });

    expect(reply.ok, reply.message).toBe(true);
    expect(orders).toHaveLength(1);
    const body = orders[0]!;
    expect(body["action"]).toBe("BUY");
    expect(Number(body["stop_loss"])).toBeLessThan(2650.6);
    expect(Number(body["take_profit"])).toBeGreaterThan(2650.6);
    expect(reply.stopLoss).toBe(Number(body["stop_loss"]));
    expect(reply.takeProfit).toBe(Number(body["take_profit"]));
    expect(Number(Number(body["stop_loss"]).toFixed(2))).toBe(Number(body["stop_loss"]));
    expect(Number(Number(body["take_profit"]).toFixed(2))).toBe(Number(body["take_profit"]));
  });

  it("SELL Scanner plan reaches MT5 as SELL with TP below and SL above the live entry", async () => {
    const orders = stubExecutionBridge({
      symbol: "XAUUSDm",
      bid: 2650.4,
      ask: 2650.6,
      digits: 2,
      stopsLevel: 20,
    });
    const reply = await executeAnalysedSignal({
      credentials: CREDENTIALS,
      symbol: "XAUUSDm",
      direction: "SELL",
      analysisEntry: 2652,
      lotSize: 0.1,
      trades: 1,
      stopLoss: 2654,
      takeProfit: 2649,
    });

    expect(reply.ok, reply.message).toBe(true);
    const body = orders[0]!;
    expect(body["action"]).toBe("SELL");
    expect(Number(body["stop_loss"])).toBeGreaterThan(2650.4);
    expect(Number(body["take_profit"])).toBeLessThan(2650.4);
    expect(reply.stopLoss).toBe(Number(body["stop_loss"]));
    expect(reply.takeProfit).toBe(Number(body["take_profit"]));
  });

  it("shows the stronger side and returns executable levels when the strategy setup is unconfirmed", () => {
    const entry = strictTrendSeries({ direction: "BUY", base: 100 });
    const htf = strictTrendSeries({ direction: "SELL", base: 100 });
    const levels = strategyLevels({
      strategy: "breakout",
      candles: entry.candles,
      ask: entry.ask,
      bid: entry.bid,
      price: (entry.ask + entry.bid) / 2,
      atr: 0.05,
      stopLow: entry.bid,
      stopHigh: entry.ask,
      higherTimeframeCandles: htf.candles,
      higherTimeframeLabel: "30m",
      digits: 5,
    });

    expect(levels).not.toBeNull();
    expect(levels!.signal).toBe("BUY");
    expect(levels!.tp1).toBeGreaterThan(levels!.entry);
    expect(levels!.sl).toBeLessThan(levels!.entry);
    expect(levels!.reason).not.toMatch(/NO TRADE/i);
  });
});
