import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { BRIDGE_URL } from "../src/lib/bridge-client";
import {
  fetchScalperStatus,
  planFromAllowedQuotes,
  startScalperOnBridge,
  stopScalperOnBridge,
} from "../src/lib/scalper-bridge";

/**
 * SCALPER START MUST GO TO THE BRIDGE — AND NOWHERE ELSE.
 *
 * The VPS daemon owns scalper trading, so the only request a scalper start may
 * make is POST /scalper/start. These tests drive the real client with a stubbed
 * fetch and assert the URL, the body the bridge's FastAPI model requires, and
 * the absence of any /trade/execute call.
 */

/** The address hardcoded in the app — there is no per-device setting any more. */
const BRIDGE = BRIDGE_URL;

type Captured = { url: string; method: string; body: unknown; headers: Record<string, string> };

function stubBridge(
  reply: (target: string) => { status?: number; payload: Record<string, unknown> },
): Captured[] {
  const captured: Captured[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const capturedInit = init ?? {};
      captured.push({
        url: target,
        method: (capturedInit.method ?? "GET").toUpperCase(),
        body: capturedInit.body ? JSON.parse(String(capturedInit.body)) : undefined,
        headers: (capturedInit.headers ?? {}) as Record<string, string>,
      });
      const { status = 200, payload } = reply(target);
      return {
        ok: status < 400,
        status,
        json: async () => payload,
      } as unknown as Response;
    }),
  );
  return captured;
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("scalper start", () => {
  it("posts the Allowed Quotes to /scalper/start only", async () => {
    const calls = stubBridge(() => ({ payload: { ok: true, running: true, message: "started" } }));

    const result = await startScalperOnBridge(
      [
        { symbol: "XAUUSDm", lot: 0.01, trades: 4 },
        { symbol: "BTCUSDm", lot: 0.02, trades: 10 },
      ],
      "Apex Sniper Pro V6+",
    );

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BRIDGE}/scalper/start`);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({
      symbol: "XAUUSDm,BTCUSDm",
      lot: 0.01,
      trade_count: 4,
      // THE ROBOT'S EXACT NAME rides with the plan: the daemon stamps it on
      // every order, so a missing field would mean a generic comment.
      ea_name: "Apex Sniper Pro V6+",
      // THE CHART rides with the plan too: the daemon reads its candles, its
      // staleness window and its post-stop wait on this timeframe.
      timeframe: "15m",
      // The per-user Execute all signals switch — OFF by default.
      execute_all_signals: false,
    });
    expect(calls[0]?.headers["x-bridge-key"]).toBeTruthy();
    // NOTHING may execute a trade from the app in scalper mode.
    expect(calls.some((call) => call.url.includes("/trade/execute"))).toBe(false);
  });

  it("sends execute_all_signals when the caller turns it ON", async () => {
    const calls = stubBridge(() => ({ payload: { ok: true, running: true, message: "started" } }));

    const result = await startScalperOnBridge(
      [{ symbol: "XAUUSDm", lot: 0.1, trades: 2 }],
      "Robot",
      "15m",
      true,
    );

    expect(result.ok).toBe(true);
    expect(calls[0]?.body.execute_all_signals).toBe(true);
  });

  it("reports the bridge's own error on a non-200 and never claims it started", async () => {
    stubBridge(() => ({ status: 401, payload: { detail: "Invalid bridge key" } }));

    const result = await startScalperOnBridge([{ symbol: "XAUUSDm", lot: 0.01, trades: 1 }], "");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("401");
      expect(result.error).toContain("Invalid bridge key");
    }
  });

  it("refuses a 200 that does not report the daemon as running", async () => {
    stubBridge(() => ({ payload: { ok: true, running: false } }));

    const result = await startScalperOnBridge([{ symbol: "XAUUSDm", lot: 0.01, trades: 1 }]);

    expect(result.ok).toBe(false);
  });

  it("will not start on a quote whose trade count is zero", async () => {
    const calls = stubBridge(() => ({ payload: { ok: true, running: true } }));

    const result = await startScalperOnBridge([]);

    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("scalper stop", () => {
  it("posts an empty body to /scalper/stop", async () => {
    const calls = stubBridge(() => ({ payload: { ok: true, running: false, message: "stopped" } }));

    const result = await stopScalperOnBridge();

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BRIDGE}/scalper/stop`);
    expect(calls[0]?.body).toEqual({});
  });

  it("keeps the failure when the bridge does not confirm the stop", async () => {
    stubBridge(() => ({ payload: { ok: true, running: true } }));

    const result = await stopScalperOnBridge();

    expect(result.ok).toBe(false);
  });
});

describe("scalper status", () => {
  it("reads the daemon's real state, version and symbols", async () => {
    const calls = stubBridge(() => ({
      payload: {
        ok: true,
        running: true,
        symbol: "XAUUSDm,BTCUSDm",
        lot: 0.01,
        trade_count: 4,
        started_at: "2026-10-28T10:00:00+00:00",
        stopped_at: null,
        positions_managed: 3,
        log: [
          "POST /scalper/start -> daemon STARTED (symbol=XAUUSDm,BTCUSDm, lot=0.01, trade_count=4)",
          "DAEMON v3.1 idle — waiting for /scalper/start",
          "BATCH 1 OPENED — BUY XAUUSDm",
        ],
      },
    }));

    const result = await fetchScalperStatus();

    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.url).toBe(`${BRIDGE}/scalper/status`);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status.running).toBe(true);
      expect(result.status.version).toBe("3.1");
      expect(result.status.symbols).toEqual(["XAUUSDm", "BTCUSDm"]);
      expect(result.status.trades).toBe(4);
      expect(result.status.positions).toBe(3);
      expect(result.status.message).toBe("BATCH 1 OPENED — BUY XAUUSDm");
      // Nothing was reported on the book, so nothing is claimed.
      expect(result.status.fills).toEqual([]);
    }
  });

  it("reads the legs really open on the broker's book", async () => {
    stubBridge(() => ({
      payload: {
        ok: true,
        running: true,
        symbol: "XAUUSDm",
        lot: 0.01,
        trade_count: 3,
        positions_managed: 2,
        positions: {
          "55123": {
            symbol: "XAUUSDm",
            type: "BUY",
            volume: 0.01,
            price_open: 2412.35,
            sl: 2405.5,
            tp: 2440,
            profit: 1.75,
            batch: 4,
          },
          "55124": {
            symbol: "XAUUSDm",
            type: "SELL",
            volume: 0.02,
            price_open: 2413.1,
            sl: 2420.5,
            tp: 0,
            profit: -0.4,
            batch: 4,
          },
        },
        log: ["BATCH 4 OPENED — EXECUTED BUY XAUUSDm · 2 × 0.01 lots"],
      },
    }));

    const result = await fetchScalperStatus();

    expect(result.ok).toBe(true);
    if (result.ok) {
      // Every leg carries the broker's own ticket, side, entry and stop — the
      // app announces these exactly like a normal-mode fill.
      expect(result.status.fills).toHaveLength(2);
      expect(result.status.fills[0]).toMatchObject({
        ticket: "55123",
        symbol: "XAUUSDm",
        side: "BUY",
        lots: 0.01,
        entry: 2412.35,
        stopLoss: 2405.5,
        takeProfit: 2440,
        batch: 4,
      });
      expect(result.status.fills[1]).toMatchObject({ ticket: "55124", side: "SELL", lots: 0.02 });
    }
  });

  it("reports an unreachable bridge instead of a fake idle state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("Failed to fetch");
      }),
    );

    const result = await fetchScalperStatus();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      // The real reason goes on screen — never the bridge URL.
      expect(result.error).toContain("network unreachable");
      expect(result.error).not.toContain(BRIDGE);
    }
  });
});

describe("allowed quotes → daemon plan", () => {
  it("keeps symbols with a trade count above zero and defaults the lot", () => {
    expect(
      planFromAllowedQuotes([
        { symbol: " XAUUSDm ", lotSize: "0.01", maxTrades: "4" },
        { symbol: "BTCUSDm", lotSize: "", maxTrades: "0" },
        { symbol: "", lotSize: "0.01", maxTrades: "2" },
        { symbol: "EURUSD", lotSize: "abc", maxTrades: "3" },
      ]),
    ).toEqual([
      { symbol: "XAUUSDm", lot: 0.01, trades: 4 },
      { symbol: "EURUSD", lot: 0.01, trades: 3 },
    ]);
  });
});
