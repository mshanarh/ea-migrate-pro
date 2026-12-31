import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BROKER_SERVERS,
  FALLBACK_SERVERS,
  SERVER_NOT_AVAILABLE_MESSAGE,
  findAllowedServer,
  groupServersByBroker,
  loadBridgeServers,
} from "../src/lib/broker-servers";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("broker server fallback list", () => {
  it("keeps only the real servers for the fallback", () => {
    expect(BROKER_SERVERS).toEqual({
      Exness: ["Exness-MT5Real9", "Exness-MT5Real10", "Exness-MT5Trial9", "Exness-MT5Trial10"],
      Headway: ["Headway-Demo"],
      JustMarkets: ["JustMarkets-Demo"],
      "RCG Markets": ["RCGMarkets-Real"],
      XM: [
        "XMGlobal-MT5 2",
        "XMGlobal-MT5 5",
        "XMGlobal-MT5 6",
        "XMGlobal-MT5 10",
        "XMGlobal-MT5 13",
        "XMGlobal-MT5 19",
      ],
    });
    for (const guessed of ["Exness-MT5Real", "Exness-MT5Real8", "HFMarkets-Live", "HFMarkets-Demo", "ICMarketsSC-MT5"]) {
      expect(FALLBACK_SERVERS).not.toContain(guessed);
    }
  });

  it("groups servers by the text before the first dash", () => {
    const groups = groupServersByBroker([
      "Exness-MT5Real9",
      "XMGlobal-MT5 2",
      "XMGlobal-MT5 10",
      "Exness-MT5Real10",
      "RCGMarkets-Real",
      "NoDashServer",
    ]);
    expect(groups).toEqual([
      { broker: "Exness", servers: ["Exness-MT5Real9", "Exness-MT5Real10"] },
      { broker: "NoDashServer", servers: ["NoDashServer"] },
      { broker: "RCGMarkets", servers: ["RCGMarkets-Real"] },
      { broker: "XMGlobal", servers: ["XMGlobal-MT5 2", "XMGlobal-MT5 10"] },
    ]);
  });

  it("accepts only servers in the list, case-insensitively, and returns the canonical name", () => {
    const allowed = ["Exness-MT5Real9", "RazorMarkets-Live"];
    expect(findAllowedServer("  exness-mt5real9 ", allowed)).toBe("Exness-MT5Real9");
    expect(findAllowedServer("Unknown-Broker", allowed)).toBeNull();
    expect(SERVER_NOT_AVAILABLE_MESSAGE).toBe(
      "This broker server is not available on our trading server yet. Contact admin to add it.",
    );
  });
});

describe("loadBridgeServers", () => {
  it("reads the real servers from GET /brokers/servers with the bridge key", async () => {
    const captured: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.push({ url: String(input), init });
        return {
          ok: true,
          status: 200,
          json: async () => ({ servers: ["Exness-MT5Real9", " RazorMarkets-Live ", "exness-mt5real10", "Exness-MT5Real9"] }),
        } as unknown as Response;
      }),
    );

    await expect(loadBridgeServers()).resolves.toEqual([
      "Exness-MT5Real9",
      "RazorMarkets-Live",
      "exness-mt5real10",
    ]);
    expect(captured[0]?.url.endsWith("/brokers/servers")).toBe(true);
    expect((captured[0]?.init?.method ?? "GET").toUpperCase()).toBe("GET");
    const headers = (captured[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers["x-bridge-key"]).toBe("my_secret_bridge_key_2026");
  });

  it("returns null when the bridge cannot be reached (caller uses the fallback)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    await expect(loadBridgeServers()).resolves.toBeNull();
  });
});
