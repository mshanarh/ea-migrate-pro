import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearCandleCache,
  DECISION_CANDLE_BARS,
  resolveTradeDirection,
  type BridgeCredentials,
} from "../src/lib/auto-trade";
import { strictTrendSeries } from "./breakout-fixtures";

/**
 * FAST SIGNALS — candles are read once per symbol/timeframe for the current
 * candle, entry and higher timeframes are fetched together, a failed read is
 * retried once after 8 seconds, and the cached last read (under 15 minutes
 * old) still produces the signal when the bridge cannot answer.
 */

const CREDENTIALS: BridgeCredentials = {
  login: 12345678,
  password: "super-secret",
  server: "Exness-MT5Real8",
};

const SERIES = strictTrendSeries({ direction: "BUY", base: 2650, forming: true });

type Captured = { url: string; body: Record<string, unknown> };

function stubBridge(options: {
  candles?: (body: Record<string, unknown>) => Record<string, unknown>;
  calls?: Captured[];
}): Captured[] {
  const captured = options.calls ?? [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      captured.push({ url: target, body });
      if (target.endsWith("/symbol/candles")) {
        const reply = options.candles
          ? options.candles(body)
          : { ok: true, candles: SERIES.candles };
        return { ok: true, status: 200, json: async () => reply } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          symbol: "XAUUSD",
          bid: SERIES.bid,
          ask: SERIES.ask,
          digits: 2,
          point: 0.01,
          stops_level: 0,
        }),
      } as unknown as Response;
    }),
  );
  return captured;
}

function candleRequests(captured: Captured[]): Captured[] {
  return captured.filter((request) => request.url.endsWith("/symbol/candles"));
}

beforeEach(() => {
  clearCandleCache();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  clearCandleCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fast candle reads", () => {
  it("fetches the entry and higher timeframe in parallel with only the bars needed", async () => {
    const captured = stubBridge({});

    const result = await resolveTradeDirection("XAUUSD", { credentials: CREDENTIALS });

    expect(result.direction.type).toBe("BUY");
    const requests = candleRequests(captured);
    expect(requests.map((request) => request.body["timeframe"])).toEqual(["15m", "30m"]);
    expect(requests.every((request) => request.body["count"] === DECISION_CANDLE_BARS)).toBe(true);
  });

  it("uses the cached candles for the current candle on a repeat scan — no second fetch", async () => {
    const captured = stubBridge({});

    const first = await resolveTradeDirection("XAUUSD", { credentials: CREDENTIALS });
    const requestsAfterFirst = candleRequests(captured).length;
    const second = await resolveTradeDirection("XAUUSD", { credentials: CREDENTIALS });

    expect(first.direction.type).toBe("BUY");
    expect(second.direction.type).toBe("BUY");
    expect(requestsAfterFirst).toBe(2);
    // The repeat START/Scan answered from the cache: no new candle requests.
    expect(candleRequests(captured).length).toBe(requestsAfterFirst);
  });

  it("uses the cached last read when the bridge fails inside 15 minutes", async () => {
    const captured: Captured[] = [];
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    stubBridge({ calls: captured });

    const first = await resolveTradeDirection("XAUUSD", {
      credentials: CREDENTIALS,
      timeframe: "1m",
    });
    expect(first.direction.type).toBe("BUY");

    // Next 1m candle: the cache from the last read is still under 15 minutes.
    now += 2 * 60 * 1000;
    vi.unstubAllGlobals();
    stubBridge({
      calls: captured,
      candles: () => ({ ok: true, candles: [] }),
    });

    const second = await resolveTradeDirection("XAUUSD", {
      credentials: CREDENTIALS,
      timeframe: "1m",
    });

    expect(second.direction.type).toBe("BUY");
    nowSpy.mockRestore();
  });

  it("reports the exact timeout error when there is no cache", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL, init?: RequestInit) => {
        const target = String(url);
        if (target.endsWith("/symbol/price")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              symbol: "XAUUSD",
              bid: SERIES.bid,
              ask: SERIES.ask,
              digits: 2,
              point: 0.01,
              stops_level: 0,
            }),
          } as unknown as Response);
        }
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        });
      }),
    );

    const promise = resolveTradeDirection("XAUUSD", { credentials: CREDENTIALS });
    const rejection = expect(promise).rejects.toThrow("Bridge did not answer in 8s");
    // First attempt times out at 8s, then the single retry times out at 16s.
    await vi.advanceTimersByTimeAsync(8_000);
    await vi.advanceTimersByTimeAsync(8_000);
    await rejection;

    vi.useRealTimers();
  });
});
