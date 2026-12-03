import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * THE BRIDGE ADDRESS COMES FROM `VITE_MT5_BRIDGE_URL`.
 *
 * The build-time variable wins (trimmed, no trailing slash), the default
 * tunnel covers an empty variable, and nothing is ever read from device
 * storage. Test bridge and every scalper call read the same constant.
 */

const EXPECTED_URL = "https://deal-formed-answers-pump.trycloudflare.com";

/** A fresh copy of the module, so nothing is shared between assertions. */
async function freshModule() {
  vi.resetModules();
  return import("../src/lib/bridge-client");
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("bridge address", () => {
  it("falls back to the default tunnel when the env var is empty", async () => {
    const { getBridgeUrl, BRIDGE_URL } = await freshModule();
    expect(BRIDGE_URL).toBe(EXPECTED_URL);
    expect(getBridgeUrl()).toBe(EXPECTED_URL);
  });

  it("ignores any address left in device storage by an older build", async () => {
    window.localStorage.setItem("eamp.bridge.url.v1", "https://stale-tunnel.trycloudflare.com");
    window.localStorage.setItem("bridgeUrl", "http://localhost:8000");
    const { getBridgeUrl } = await freshModule();
    expect(getBridgeUrl()).toBe(EXPECTED_URL);
  });

  it("uses VITE_MT5_BRIDGE_URL, trimmed and without a trailing slash", async () => {
    vi.stubEnv("VITE_MT5_BRIDGE_URL", "  https://from-env.example.com/  ");
    vi.stubEnv("VITE_BRIDGE_URL", "https://also-from-env.example.com");
    const { getBridgeUrl, BRIDGE_URL } = await freshModule();
    expect(BRIDGE_URL).toBe("https://from-env.example.com");
    expect(getBridgeUrl()).toBe("https://from-env.example.com");
  });

  it("falls back when the env var is only whitespace", async () => {
    vi.stubEnv("VITE_MT5_BRIDGE_URL", "   ");
    const { getBridgeUrl } = await freshModule();
    expect(getBridgeUrl()).toBe(EXPECTED_URL);
  });

  it("exposes no setter and no loader — the address cannot be changed at runtime", async () => {
    const mod = (await freshModule()) as Record<string, unknown>;
    expect(mod["setBridgeUrl"]).toBeUndefined();
    expect(mod["loadBridgeConfig"]).toBeUndefined();
    expect(mod["normalizeBridgeUrl"]).toBeUndefined();
  });

  it("reports the host without a protocol for short messages", async () => {
    const { bridgeHost, getBridgeUrl } = await freshModule();
    expect(bridgeHost()).toBe("deal-formed-answers-pump.trycloudflare.com");
    expect(bridgeHost(getBridgeUrl())).toBe("deal-formed-answers-pump.trycloudflare.com");
  });
});

describe("failure messages", () => {
  it("names the real reason in the user's terms — and NEVER the address", async () => {
    const { bridgeUnreachableMessage } = await freshModule();
    const message = bridgeUnreachableMessage(new TypeError("Failed to fetch"));
    expect(message).toContain("DNS/hostname not found");
    // THE ADDRESS IS AN IMPLEMENTATION DETAIL: it is logged, never displayed.
    expect(message).not.toContain(EXPECTED_URL);
    expect(message).not.toContain("trycloudflare");
  });

  it("never reports a browser timeout as the generic phrase", async () => {
    const { describeBridgeFailure } = await freshModule();
    const timeout = new DOMException("signal timed out", "TimeoutError");
    const reason = describeBridgeFailure(timeout, 10_000);
    expect(reason).toContain("timeout");
    expect(reason).toContain("10s");
    expect(reason).not.toContain("signal timed out");
  });
});

/**
 * TEST BRIDGE — three exact outcomes, a 10-second bound and the real reason,
 * always against the one hardcoded address.
 */
describe("testBridgeConnection", () => {
  it("answers Bridge OK on HTTP 200 and calls /scalper/status on the hardcoded address", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return { ok: true, status: 200, json: async () => ({ running: false }) } as unknown as Response;
      }),
    );
    const { testBridgeConnection } = await freshModule();

    await expect(testBridgeConnection()).resolves.toMatchObject({ kind: "ok", url: EXPECTED_URL });
    expect(calls[0]).toBe(`${EXPECTED_URL}/scalper/status`);
  });

  it("sends the bridge key header", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }) as unknown as Response),
    );
    const { testBridgeConnection } = await freshModule();
    await testBridgeConnection();
    const init = (vi.mocked(fetch).mock.calls[0]?.[1] ?? {}) as RequestInit;
    expect((init.headers as Record<string, string>)["x-bridge-key"]).toBe("my_secret_bridge_key_2026");
  });

  it("reports the bridge's HTTP code when it answers with an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 502, json: async () => null }) as unknown as Response),
    );
    const { testBridgeConnection } = await freshModule();
    await expect(testBridgeConnection()).resolves.toEqual({
      kind: "http",
      url: EXPECTED_URL,
      status: 502,
    });
  });

  it("calls a timeout a timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("signal timed out", "TimeoutError");
      }),
    );
    const { testBridgeConnection } = await freshModule();
    const result = await testBridgeConnection();
    expect(result.kind).toBe("unreachable");
    if (result.kind !== "unreachable") return;
    expect(result.reason).toContain("timeout");
    expect(result.reason).not.toContain("signal timed out");
  });

  it("names a dead hostname/refused connection instead of guessing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    const { testBridgeConnection } = await freshModule();
    const result = await testBridgeConnection();
    expect(result.kind).toBe("unreachable");
    if (result.kind !== "unreachable") return;
    expect(result.reason).toContain("DNS/hostname not found");
  });

  it("tells a CORS refusal apart from a dead host", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        // The no-CORS probe answers; the real request was blocked.
        if (init?.mode === "no-cors") return { ok: true, status: 0 } as unknown as Response;
        throw new TypeError("Failed to fetch");
      }),
    );
    const { testBridgeConnection } = await freshModule();
    const result = await testBridgeConnection();
    expect(result.kind).toBe("unreachable");
    if (result.kind !== "unreachable") return;
    expect(result.reason).toContain("CORS");
  });
});
