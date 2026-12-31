/**
 * MT5 bridge connection details for DIRECT browser → bridge calls.
 *
 * The production app is a static Vite site (no server functions), so the
 * scanner's Execute flow, the live-price lookup for SL/TP and the MetaTrader
 * TEST CONNECTION hit the bridge straight from the browser. The bridge allows
 * CORS from the app's origins (verified).
 *
 * THE ADDRESS COMES FROM `VITE_MT5_BRIDGE_URL`, WITH ONE FALLBACK.
 *
 * The bridge now sits behind a permanent server address, so the default below
 * is stable. `VITE_MT5_BRIDGE_URL` stays an optional override: it is trimmed
 * and its trailing slash removed, and when it is empty the default is used.
 *
 * There is still exactly ONE address at runtime: Test bridge, /scalper/start,
 * /scalper/stop and /scalper/status, quotes, candles and execution all read it
 * through `BRIDGE_URL` / `getBridgeUrl()`, so they can never disagree and no
 * screen ever asks for it. Nothing is cached on the device.
 *
 * The bridge KEY is not a VITE_ variable: a `VITE_` value is inlined into the
 * client bundle. It stays in this module and is never logged.
 */
export const BRIDGE_KEY = "my_secret_bridge_key_2026";

/** The permanent production server, used when `VITE_MT5_BRIDGE_URL` is empty. */
const DEFAULT_BRIDGE_URL = "https://bridge.94-237-121-146.sslip.io";

/** `VITE_MT5_BRIDGE_URL`, trimmed and with any trailing slash removed. */
function configuredBridgeUrl(): string {
  const raw = (import.meta.env["VITE_MT5_BRIDGE_URL"] as string | undefined) ?? "";
  return raw.trim().replace(/\/+$/, "");
}

/** THE bridge address. The single source of truth for every bridge call. */
export const BRIDGE_URL = configuredBridgeUrl() || DEFAULT_BRIDGE_URL;

/** The address in use right now — every request reads this. */
export function getBridgeUrl(): string {
  return BRIDGE_URL;
}

/** Host only, for messages that should stay short. */
export function bridgeHost(url: string = BRIDGE_URL): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/* ── failure diagnosis ───────────────────────────────────────────────────── */

/**
 * The test button and the status poll wait 20 s: the bridge runs on Ubuntu
 * (MT5 under Wine through mt5linux), where a status read can be slower than
 * the old 10 s bound.
 */
export const BRIDGE_PROBE_TIMEOUT_MS = 20_000;
/** Start/stop wait for the daemon to answer — still bounded, never a freeze. */
export const BRIDGE_COMMAND_TIMEOUT_MS = 30_000;
/**
 * AN ORDER IS A SLOW JOB, NOT A PROBE. The first call after a bridge restart
 * logs the MT5 terminal in before it can send; that can take tens of seconds
 * on Windows. Without a bound the app's fetch simply hangs, the Android WebView
 * eventually kills it with a bare `TypeError`, and the trader is told the
 * server is unreachable while it is in fact working. 60 s gives the login room
 * and still ends in a message that names the real cause.
 */
export const BRIDGE_TRADE_TIMEOUT_MS = 60_000;

/**
 * THE REAL REASON A BRIDGE CALL FAILED — in the user's terms.
 *
 * `AbortSignal.timeout()` rejects with a DOMException whose message is literally
 * "signal timed out", and every caller used to print that, so a DEAD HOSTNAME
 * and a SLOW DAEMON both looked like "signal timed out". A timeout is now
 * called a timeout, a refused/DNS/TLS failure is called a network failure, and
 * anything else carries its own message. Never a generic phrase.
 */
export function describeBridgeFailure(error: unknown, timeoutMs: number = BRIDGE_PROBE_TIMEOUT_MS): string {
  const record = (error ?? {}) as { name?: unknown; message?: unknown };
  const name = typeof record.name === "string" ? record.name : "";
  const message = typeof record.message === "string" ? record.message.trim() : String(error ?? "").trim();
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  if (name === "TimeoutError" || /signal timed out|timed out|timeout/i.test(message)) {
    return `timeout — the bridge did not answer within ${seconds}s`;
  }
  if (name === "AbortError") return "request was cancelled";
  // The browser deliberately hides DNS vs refused vs TLS behind one opaque
  // TypeError; the caller adds a probe when it needs to tell them apart.
  if (/failed to fetch|networkerror|load failed|network request failed|err_connection|err_name|err_cert/i.test(message)) {
    return "network unreachable — DNS/hostname not found, connection refused or TLS error";
  }
  return message || "network unreachable — the request could not be completed";
}

/** Is the host answering at all (ignoring CORS)? Used only to name the reason. */
async function probeHostAnswers(baseUrl: string): Promise<boolean> {
  try {
    await fetch(baseUrl, {
      method: "GET",
      mode: "no-cors",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    return true;
  } catch {
    return false;
  }
}

export type BridgeTestResult =
  | { kind: "ok"; url: string; latencyMs: number }
  | { kind: "http"; url: string; status: number }
  | { kind: "unreachable"; url: string; reason: string };

/**
 * TEST BRIDGE — `GET {BRIDGE_URL}/scalper/status` with a 20 s bound.
 *
 * Three outcomes, and nothing else: OK, an HTTP error with its real code, or
 * unreachable with the real reason. A CORS refusal and a dead hostname are
 * different answers, so the opaque `TypeError` is probed once more without CORS
 * to find out which one it was. No argument: the address is not configurable.
 */
export async function testBridgeConnection(): Promise<BridgeTestResult> {
  const url = BRIDGE_URL;
  const startedAt = Date.now();
  try {
    const response = await fetch(`${url}/scalper/status`, {
      method: "GET",
      cache: "no-store",
      headers: { accept: "application/json", "x-bridge-key": BRIDGE_KEY },
      signal: AbortSignal.timeout(BRIDGE_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return { kind: "http", url, status: response.status };
    return { kind: "ok", url, latencyMs: Date.now() - startedAt };
  } catch (error) {
    const reason = describeBridgeFailure(error, BRIDGE_PROBE_TIMEOUT_MS);
    if (!reason.startsWith("network unreachable")) {
      return { kind: "unreachable", url, reason };
    }
    const answers = await probeHostAnswers(url);
    return {
      kind: "unreachable",
      url,
      reason: answers
        ? "the address answered but blocked the request (CORS) — check the bridge's allowed origins"
        : "DNS/hostname not found, connection refused or TLS error",
    };
  }
}

/**
 * WHY THE CALL FAILED — in the user's terms, and NEVER the address.
 *
 * The bridge URL is an implementation detail (a server hostname);
 * it is logged for diagnosis but must never appear on screen. What the trader
 * needs is the reason — a timeout is a timeout, a dead hostname is a network
 * failure — never "signal timed out" and never a URL they cannot act on.
 */
export function bridgeUnreachableMessage(error?: unknown): string {
  const reason = error === undefined || error === null || error === "" ? "" : describeBridgeFailure(error);
  return `Could not reach the trading server${reason ? ` (${reason})` : ""} — check the connection and that the bridge is running.`;
}

/**
 * Ordered candidates to try when a broker refuses the robot's exact symbol
 * name — brokers brand the same market differently (BTCUSDm on Exness,
 * BTCUSD.i elsewhere, glued XAUUSDM…). The bridge (v0.3+) resolves names
 * itself against the broker's own symbol list; this candidate list keeps the
 * retry working against older bridges too.
 */
/**
 * BRIDGE REQUEST WITH ONE AUTOMATIC RETRY.
 *
 * When the bridge is switching accounts, a request that waited in its queue
 * gets HTTP 503 "Bridge is switching accounts — retrying". The app retries
 * that request ONCE after a short pause before any error is shown.
 */
export async function bridgeFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  timeoutMs?: number,
): Promise<Response> {
  const run = () => {
    const next: RequestInit = { ...init };
    if (timeoutMs !== undefined) next.signal = AbortSignal.timeout(timeoutMs);
    return fetch(input, next);
  };
  const isSwitching = async (response: Response): Promise<boolean> => {
    if (response.status !== 503) return false;
    try {
      const payload = (await response.clone().json()) as Record<string, unknown>;
      const text = [payload["message"], payload["detail"], payload["error"]]
        .filter((value): value is string => typeof value === "string")
        .join(" ");
      return /switching accounts/i.test(text);
    } catch {
      return false;
    }
  };
  const first = await run();
  if (!(await isSwitching(first))) return first;
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  return run();
}

/**
 * True when the text says the SYMBOL NAME is missing on the broker. A real
 * execution refusal (bad volume, stops, margin, "request is invalid") is NOT a
 * not-found error, even when its wording mentions "symbol".
 */
export function isSymbolNotFoundMessage(text: string): boolean {
  return (
    /symbol/i.test(text) &&
    /not found|not listed|not available|no such|unknown|does not exist|couldn't match|could not match|isn't available/i.test(text)
  );
}

/**
 * Pick the error to show after the exact symbol and its fallback names failed.
 * Keep a real broker/execution error (exact symbol first, then any fallback);
 * show "symbol not found" only when every name was really not found.
 */
export function chooseSymbolRetryError<T>(
  exact: { raw: string; error: T },
  candidates: Array<{ raw: string; error: T }>,
): T {
  if (!isSymbolNotFoundMessage(exact.raw)) return exact.error;
  for (const candidate of candidates) {
    if (!isSymbolNotFoundMessage(candidate.raw)) return candidate.error;
  }
  return candidates.length > 0 ? candidates[candidates.length - 1]!.error : exact.error;
}

export function bridgeSymbolCandidates(symbol: string): string[] {
  const raw = symbol.trim();
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!cleaned) return raw ? [raw] : [];
  // Glued broker suffix (XAUUSDM → XAUUSD): strip one trailing brand letter
  // only when a real base remains (mirrors the scanner's stripBrokerSuffixes).
  let base = cleaned;
  if (/[MCIZ]$/.test(base) && base.length - 1 >= 5) base = base.slice(0, -1);
  const out: string[] = [];
  const push = (value: string) => {
    if (!value) return;
    if (out.some((item) => item.toUpperCase() === value.toUpperCase())) return;
    out.push(value);
  };
  push(raw);
  push(base);
  for (const suffix of ["m", ".m", "c", ".c", "i", ".i", "z", ".z", "M"]) push(base + suffix);
  push(cleaned);
  return out.slice(0, 12);
}
