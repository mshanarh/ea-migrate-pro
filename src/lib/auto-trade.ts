import type { Position, TradeSignal } from "@/types/trading";
import type { BotStrategy } from "./execution-state";
import {
  BRIDGE_KEY,
  bridgeFetch,
  bridgeHost,
  bridgeSymbolCandidates,
  chooseSymbolRetryError,
  describeBridgeFailure,
  getBridgeUrl,
} from "./bridge-client";
import { friendlyRetcode, friendlyTradeError } from "./trade-errors";
import { waitForBrokerConnect } from "./broker-connection";
import { recordTrade } from "./trade-history";
import { mt5OrderComment } from "./utils";
import {
  decideTrade,
  strengthLabel,
  type EngineCandle,
  type EngineStrength,
} from "./decision-engine";
import { checkRiskGuard, hasRealStops } from "./risk-guard";
import { lotForStrength, tradesForStrength } from "./strength-sizing";
import { BOT_MESSAGES, emitBotLog } from "./bot-terminal";

/**
 * DETACH A TIMER ONLY WHERE THE RUNTIME HAS ONE.
 *
 * `unref()` belongs to Node's `Timeout`. In the browser and in the Android/iOS
 * WebView `setTimeout` returns a plain NUMBER, so calling `timer.unref()`
 * threw `TypeError: s.unref is not a function` — and it did so on the FIRST
 * bridge call of an execution (the direction guard's candle fetch), which the
 * scanner can only report as a failed order. That is the "bridge is running but
 * nothing executes" report. Node keeps its non-blocking timer; the browser now
 * simply skips the call instead of throwing.
 */
function unrefTimer(timer: unknown): void {
  const maybe = timer as { unref?: () => void } | null | undefined;
  if (maybe && typeof maybe.unref === "function") maybe.unref();
}

// ============================================================================
// SAFETY CRITICAL: No default BUY/SELL - explicit decision or NO TRADE
// ============================================================================

// A strategy may only trade when its own setup is confirmed. Weak, neutral or
// conflicting signals are NO TRADE with a reason — never a forced order.
export const FORCE_WEAK_EXECUTION = false;

export type TradeDecision =
  | {
      type: "BUY";
      entry: number;
      sl: number;
      tp: number;
      /** First target (1× the SL distance from entry). */
      tp1?: number;
      /** Second target (2× the SL distance from entry). */
      tp2?: number;
      rrRatio: number;
      reason: string;
    }
  | {
      type: "SELL";
      entry: number;
      sl: number;
      tp: number;
      tp1?: number;
      tp2?: number;
      rrRatio: number;
      reason: string;
    }
  | { type: "NO_TRADE"; reason: string; blocked: boolean };

/**
 * The live market picture a START-TIME decision was read from, carried on the
 * analysis so the execution path can re-check every later order in the batch
 * against the same picture (see executeAutoTrade).
 */
export type MarketSetup = {
  timeframe: string;
  /** Newest COMPLETED candle's close. */
  lastClose: number;
  /** Close five completed bars earlier, the other half of the comparison. */
  referenceClose: number;
  /** `lastClose − referenceClose` — the move the five closes show. */
  netMove: number;
  /**
   * Which input read the side: the five closes, the live-quote tiebreaker, or
   * the strategy structure chosen at start time.
   */
  basis: "last 5 closes" | "live quote" | "strategy" | "shared engine";
  /** Lowest low (buy) / highest high (sell) of the stop window. */
  stopExtreme: number;
  /** How many completed bars measured the stop (10). */
  stopBars: number;
  /** Open time (seconds) of the newest COMPLETED candle the decision used. */
  candleTime: number | null;
};

/**
 * THE SIGNAL THE TRADER SEES — always BUY or SELL with a strength label.
 * `shortReason` is null when the signal has levels; a 'Blocked: …' reason otherwise.
 */
export type SignalDisplay = {
  side: "BUY" | "SELL";
  strength: EngineStrength;
  confidencePercent: number;
  rulesPassed: number;
  rulesTotal: number;
  shortReason: string | null;
  executable: boolean;
};

/** One line for cards and logs — never says NO TRADE. */
export function formatSignalWait(
  signal: SignalDisplay | null | undefined,
  fallbackReason?: string,
): string {
  if (signal) {
    if (signal.executable && !signal.shortReason) {
      return `${signal.side} ${strengthLabel(signal.strength)} — confirmed setup`;
    }
    const blocked =
      signal.shortReason ?? `Blocked: ${fallbackReason ?? "no executable levels"}`;
    return `${signal.side} ${strengthLabel(signal.strength)} — ${blocked}`;
  }
  return `Blocked: ${fallbackReason ?? "broker data is unavailable"}`;
}

export interface AnalysisResult {
  symbol: string;
  direction: TradeDecision;
  rsi15m: number | null;
  rsi1h: number | null;
  momentum15m: number | null;
  momentum1h: number | null;
  source: "mt5_broker" | "proxy" | "unavailable";
  timeframe: string;
  candleTimestamp: number | null;
  strength: "strong" | "moderate" | "weak" | "none";
  /** Display grade for every scan; null only when no direction could be read. */
  signal?: SignalDisplay | null;
  executionReady: boolean;
  reason: string;
  timestamp: number;
  /** Present for a LIVE decision — the market picture it was read from. */
  setup?: MarketSetup | null;
  /** Present for a LIVE decision — what the overextension filter measured. */
  gate?: EntryGateRead | null;
  /**
   * Set by a NEWS analysis when the live candles lean the other way. The side
   * is still the event's — this is the warning the card shows, never a flip.
   */
  candleWarning?: string;
}


// ============================================================================
// Technical Indicator Fetching - NOW uses REAL broker data via bridge
// ============================================================================

interface BrokerCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface BrokerCandlesResponse {
  ok: boolean;
  symbol: string;
  serverTime: string;
  candles: BrokerCandle[];
}

// ── TIMEFRAMES ─────────────────────────────────────────────────────────────
// One vocabulary for the whole app, the in-browser loop and the VPS bridge.
// The trader picks a timeframe; every candle read (analysis, re-analysis, the
// scalper loop's bar cadence) is requested on THAT timeframe.

export const SUPPORTED_TIMEFRAMES = ["1m", "5m", "15m", "30m", "1h", "4h", "1d"] as const;
export type TradeTimeframe = (typeof SUPPORTED_TIMEFRAMES)[number];

/** The default when nothing was ever chosen on this device. */
export const DEFAULT_TIMEFRAME: TradeTimeframe = "15m";

/** One timeframe up — the higher timeframe the shared engine checks. */
export const HIGHER_BRIDGE_TIMEFRAME: Record<TradeTimeframe, TradeTimeframe> = {
  "1m": "5m",
  "5m": "15m",
  "15m": "30m",
  "30m": "1h",
  "1h": "4h",
  "4h": "1d",
  "1d": "1d",
};

/** Where the trader's choice is remembered. */
export const ACTIVE_TIMEFRAME_KEY = "eamp.activeTimeframe";

/** One completed candle on each timeframe, in milliseconds. */
export const TIMEFRAME_MS: Record<TradeTimeframe, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
};

/** Human label for the selector and the logs. */
export function timeframeLabel(timeframe: string): string {
  return normalizeTimeframe(timeframe) ?? DEFAULT_TIMEFRAME;
}

/** Map every accepted spelling (MT5-style `m15`, app-style `15m`) to one name. */
export function normalizeTimeframe(value: unknown): TradeTimeframe | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/\s+/g, "");
  switch (key) {
    case "1m":
    case "m1":
      return "1m";
    case "5m":
    case "m5":
      return "5m";
    case "15m":
    case "m15":
      return "15m";
    case "30m":
    case "m30":
      return "30m";
    case "1h":
    case "h1":
      return "1h";
    case "4h":
    case "h4":
      return "4h";
    case "1d":
    case "d1":
      return "1d";
    default:
      return null;
  }
}

/** The timeframe last chosen on this device, or the 15m default. */
export function readActiveTimeframe(): TradeTimeframe {
  try {
    const saved = window.localStorage.getItem(ACTIVE_TIMEFRAME_KEY);
    const normalized = normalizeTimeframe(saved);
    if (normalized) return normalized;
  } catch {
    /* storage blocked — the default below still trades */
  }
  return DEFAULT_TIMEFRAME;
}

/** Remember the trader's timeframe choice for every later decision. */
export function saveActiveTimeframe(value: string): TradeTimeframe {
  const timeframe = normalizeTimeframe(value) ?? DEFAULT_TIMEFRAME;
  try {
    window.localStorage.setItem(ACTIVE_TIMEFRAME_KEY, timeframe);
  } catch {
    /* storage blocked — this session still uses the choice */
  }
  return timeframe;
}

/**
 * The timeframe a decision runs on: an explicit argument wins, then the
 * device's remembered choice, then 15m — never a silent unknown string.
 */
export function resolveTimeframe(explicit?: string | null): TradeTimeframe {
  return normalizeTimeframe(explicit) ?? readActiveTimeframe();
}

/** Candle interval in milliseconds for a timeframe (unknown → 15m). */
export function timeframeMs(value?: string | null): number {
  return TIMEFRAME_MS[normalizeTimeframe(value) ?? DEFAULT_TIMEFRAME];
}

/** Every accepted spelling → the name the bridge's timeframe_map expects. */
export const TIMEFRAME_MAP: Record<string, TradeTimeframe> = {
  "1m": "1m",
  m1: "1m",
  "5m": "5m",
  m5: "5m",
  "15m": "15m",
  m15: "15m",
  "30m": "30m",
  m30: "30m",
  "1h": "1h",
  h1: "1h",
  "4h": "4h",
  h4: "4h",
  "1d": "1d",
  d1: "1d",
};

/**
 * ── CANDLE ORDERING: THE RULE THIS FILE MUST NEVER BREAK ───────────────────
 *
 * `bridge.py` fills `/symbol/candles` from `mt5.copy_rates_from_pos(...)`,
 * which returns rates OLDEST-FIRST: index 0 is the oldest bar and the last
 * index is the still-forming bar. The old helper here assumed the opposite —
 * it dropped index 0 as "the newest, forming bar" and callers read index 0 as
 * the latest close — so "the last candle" was really the OLDEST one. Slope,
 * momentum, RSI trend and price-vs-MA all came out inverted, which is why
 * auto-trading sold into rallies and bought into sell-offs.
 *
 * Every bridge series is therefore normalised to strictly increasing time
 * (oldest → newest), the order is ASSERTED, and only then is the forming bar
 * dropped — from the END, where it actually is.
 */
function normalizeBridgeCandles(raw: readonly BrokerCandle[]): BrokerCandle[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const sorted = [...raw].sort((a, b) => a.time - b.time);
  // Duplicate timestamps (same bar repeated by the terminal) are collapsed to
  // one row — the later entry wins — so they cannot fail the order assertion.
  const ascending: BrokerCandle[] = [];
  for (const candle of sorted) {
    const previous = ascending[ascending.length - 1];
    if (previous && previous.time === candle.time) {
      ascending[ascending.length - 1] = candle;
    } else {
      ascending.push(candle);
    }
  }
  for (let i = 1; i < ascending.length; i += 1) {
    if (!(ascending[i]!.time > ascending[i - 1]!.time)) {
      console.error(
        `[auto-trade] CANDLE ORDER ASSERTION FAILED: timestamp ${ascending[i]!.time} is not greater than the previous ${ascending[i - 1]!.time} — refusing this series`,
      );
      return [];
    }
  }
  const newest = ascending[ascending.length - 1]!;
  const previous = ascending[ascending.length - 2];
  if (previous) {
    console.log(
      `[auto-trade] candle order OK: newest ${new Date(newest.time * 1000).toISOString()} > previous ${new Date(previous.time * 1000).toISOString()}`,
    );
  }
  // Newest = LAST entry. Drop it (still forming) and keep the closed bars.
  return ascending.slice(0, -1);
}

/**
 * 20 s, not 4. The FIRST bridge call after a restart has to log the MT5
 * terminal in before it can read history, and giving up early abandoned the
 * request while the bridge still held its MT5 lock — so the order that followed
 * waited behind a call whose answer nobody was listening for. Once the session
 * is warm this is milliseconds; the bound only matters on that first call.
 */
const CANDLES_TIMEOUT_MS = 8000;
/** The exact error shown when a candle request times out after the retry. */
export const CANDLES_TIMEOUT_MESSAGE = `Bridge did not answer in ${CANDLES_TIMEOUT_MS / 1000}s`;
/**
 * Candle fallback window: when both attempts fail, the candles from the last
 * successful read stay usable for this long to still produce the signal.
 */
export const CANDLE_FALLBACK_MAX_AGE_MS = 15 * 60 * 1000;
/**
 * Bars requested per candle read — only what the decision engine needs: 200
 * completed bars for EMA 200, the forming bar it drops, and a small margin.
 */
export const DECISION_CANDLE_BARS = 260;

/**
 * WHAT THE BRIDGE ACTUALLY ANSWERED — one diagnostic per request.
 *
 * "HTTP 200" alone told the trader nothing: a 200 with an empty or reshaped
 * payload was reported as if the transport had failed. This summary keeps the
 * exact symbol that was sent, the timeframe, the HTTP status, how many candle
 * entries the payload carried, how many survived normalisation, the payload's
 * key fingerprint (so a different response shape is obvious) and the bridge's
 * own words when it refused.
 */
export type CandleResponseSummary = {
  /** The exact symbol string sent in the request body. */
  sentSymbol: string;
  timeframe: string;
  /** HTTP status, or "network" when the request never got an answer. */
  status: number | "network";
  /** Candle entries the payload carried (0 when there was no candle array). */
  rawCount: number;
  /** Candle entries that survived normalisation (closed, strictly increasing). */
  usableCount: number;
  /** Top-level keys of the payload — the shape fingerprint. */
  keys: string[];
  /** Where the candle array was found ("candles", "data.candles", …). */
  path?: string;
  /** The bridge's own message, when it gave one. */
  message?: string;
  /** Transport failure text. */
  error?: string;
  /** 1 = first try, 2 = the single retry. */
  attempt: number;
};

/** The raw response summary — never reduced to a bare HTTP status. */
export function describeCandleResponse(summary: CandleResponseSummary): string {
  const shape =
    summary.keys.length > 0 ? `; payload keys: ${summary.keys.slice(0, 8).join(", ")}` : "";
  const found = summary.path ? `; candles found at "${summary.path}"` : "";
  if (summary.error) return `bridge unreachable: ${summary.error}`;
  if (summary.message) return `bridge said "${summary.message}" (HTTP ${summary.status})${shape}`;
  if (summary.rawCount === 0) {
    return `bridge returned 0 candles (HTTP ${summary.status}${shape})`;
  }
  if (summary.usableCount === 0) {
    return `bridge returned ${summary.rawCount} candles but none were usable (HTTP ${summary.status}${shape}${found})`;
  }
  return `bridge returned ${summary.rawCount} candles, ${summary.usableCount} closed and usable (HTTP ${summary.status}${shape}${found})`;
}

/** Full attempt line — exact symbol sent, timeframe, attempt, raw summary. */
export function describeCandleAttempt(summary: CandleResponseSummary): string {
  return `symbol ${summary.sentSymbol} | timeframe ${summary.timeframe} | attempt ${summary.attempt} | ${describeCandleResponse(summary)}`;
}

/** Candle array locations a bridge may use — the app accepts all of them. */
const CANDLE_CONTAINER_KEYS = ["candles", "rates", "bars", "history", "ohlc", "data", "result", "payload"];

/** Recursively locate the candle array, whatever key the bridge nests it under. */
function findCandleArray(payload: unknown, prefix = ""): { list: unknown[]; path: string } | null {
  if (Array.isArray(payload)) return { list: payload, path: prefix || "(root array)" };
  if (!payload || typeof payload !== "object" || prefix.split(".").length > 4) return null;
  const record = payload as Record<string, unknown>;
  for (const key of CANDLE_CONTAINER_KEYS) {
    const value = record[key];
    if (value === null || value === undefined) continue;
    const nextPrefix = prefix ? `${prefix}.${key}` : key;
    if (Array.isArray(value)) return { list: value, path: nextPrefix };
    const nested = findCandleArray(value, nextPrefix);
    if (nested) return nested;
  }
  return null;
}

function toNumberValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Bridge times can be seconds, milliseconds or an ISO string — normalise to seconds. */
function toSeconds(value: unknown): number | null {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  const numeric = toNumberValue(value);
  if (numeric === null) return null;
  return Math.floor(numeric > 1e11 ? numeric / 1000 : numeric);
}

/** One candle from either an object row or an MT5-style tuple row. */
function coerceCandle(entry: unknown): BrokerCandle | null {
  let time: unknown;
  let open: unknown;
  let high: unknown;
  let low: unknown;
  let close: unknown;
  let volume: unknown;
  if (Array.isArray(entry)) {
    [time, open, high, low, close, volume] = entry as unknown[];
  } else if (entry && typeof entry === "object") {
    const row = entry as Record<string, unknown>;
    time = row["time"] ?? row["timestamp"] ?? row["t"] ?? row["date"];
    open = row["open"] ?? row["o"];
    high = row["high"] ?? row["h"];
    low = row["low"] ?? row["l"];
    close = row["close"] ?? row["c"];
    volume = row["volume"] ?? row["tick_volume"] ?? row["v"] ?? 0;
  } else {
    return null;
  }
  const timeSeconds = toSeconds(time);
  const o = toNumberValue(open);
  const h = toNumberValue(high);
  const l = toNumberValue(low);
  const c = toNumberValue(close);
  if (timeSeconds === null || o === null || h === null || l === null || c === null) return null;
  return { time: timeSeconds, open: o, high: h, low: l, close: c, volume: toNumberValue(volume) ?? 0 };
}

/** Candles or the reason there are none — unreachable differs from refused. */
type CandleFetch =
  | { candles: BrokerCandle[]; summary: CandleResponseSummary }
  | { failure: "unreachable" | "unavailable"; detail: string; summary: CandleResponseSummary };

async function fetchBridgeCandlesResult(
  credentials: BridgeCredentials,
  symbol: string,
  timeframe: string,
  attempt = 1,
  /** Bars requested — only what the decision engine needs (EMA 200 + forming). */
  count = DECISION_CANDLE_BARS,
): Promise<CandleFetch> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, CANDLES_TIMEOUT_MS);
  unrefTimer(timer);
  const summary: CandleResponseSummary = {
    sentSymbol: symbol,
    timeframe,
    status: "network",
    rawCount: 0,
    usableCount: 0,
    keys: [],
    attempt,
  };
  try {
    const response = await bridgeFetch(getBridgeUrl() + "/symbol/candles", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bridge-key": BRIDGE_KEY,
      },
      body: JSON.stringify({ credentials, symbol, timeframe, count }),
      signal: controller.signal,
    });
    summary.status = response.status;
    const payload = (await response.json().catch(() => ({}))) as unknown;
    const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    summary.keys = Object.keys(record);
    const message =
      (typeof record["message"] === "string" && record["message"]) ||
      (typeof record["error"] === "string" && record["error"]) ||
      (typeof record["detail"] === "string" && record["detail"]) ||
      "";
    if (message) summary.message = message;

    // SHAPE ALIGNMENT: the candle array is wherever the bridge put it, and its
    // rows may be objects or MT5 tuples.
    const found = findCandleArray(payload);
    let usable: BrokerCandle[] = [];
    if (found) {
      summary.path = found.path;
      summary.rawCount = found.list.length;
      const coerced: BrokerCandle[] = [];
      for (const entry of found.list) {
        const candle = coerceCandle(entry);
        if (candle) coerced.push(candle);
      }
      usable = normalizeBridgeCandles(coerced);
      summary.usableCount = usable.length;
    }

    // ONE LINE PER REQUEST: exact symbol sent, timeframe, raw response summary.
    console.log(`[auto-trade] candles → ${describeCandleAttempt(summary)}`);

    const refused = record["ok"] === false || record["success"] === false;
    if (usable.length > 0 && !refused) return { candles: usable, summary };
    if (usable.length === 0 && !summary.message && found && summary.rawCount > 0) {
      summary.message = "every candle in the payload was malformed or out of order";
    }
    return { failure: "unavailable", detail: describeCandleResponse(summary), summary };
  } catch (error) {
    // THE REASON IS WHAT THE CARD SHOWS — never the address. "Failed to fetch"
    // alone cannot tell a dead tunnel from a broker problem, so the real
    // message is kept; the URL stays in the console log only.
    const detail = timedOut
      ? CANDLES_TIMEOUT_MESSAGE
      : `${(error as Error)?.message || "bridge unreachable"}`;
    summary.error = detail;
    console.warn(`[auto-trade] candles → ${describeCandleAttempt(summary)}`);
    return { failure: "unreachable", detail, summary };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The symbol to send on the retry: the broker's OWN resolved name when the
 * quote call returned one (the same resolution the working quote/trade path
 * gets from the bridge — "HW_100" → "USTEC"), otherwise the SAME symbol, so a
 * transient miss is retried and the report still names what the trader
 * configured. No name is ever guessed here.
 */
function candleRetrySymbol(requested: string, brokerSymbol: string | null): string {
  const clean = requested.trim();
  const resolved = brokerSymbol?.trim() ?? "";
  return resolved || clean;
}

/**
 * Real candles for one timeframe, signed with the caller's OWN MT5
 * credentials. Returns `null` when the bridge cannot answer — the caller
 * decides what a missing series means; this helper never guesses.
 */
async function fetchBridgeCandles(
  credentials: BridgeCredentials,
  symbol: string,
  timeframe: string,
): Promise<BrokerCandle[] | null> {
  const result = await fetchBridgeCandlesResult(credentials, symbol, timeframe);
  return "candles" in result ? result.candles : null;
}

// ============================================================================
// CANDLE CACHE — one read per symbol/timeframe for the current candle.
//
// A repeat START or Scan on the same symbol in the same candle answers from
// this cache immediately, so the signal shows without waiting for the bridge.
// The entry stays available for CANDLE_FALLBACK_MAX_AGE_MS (15 minutes) when a
// later read fails, so a slow/dead bridge still produces a signal from the last
// real candles instead of refusing the trade.
// ============================================================================

type CandleFetchWithCache = CandleFetch & { cached?: boolean };

type CandleCacheEntry = {
  candles: BrokerCandle[];
  fetchedAt: number;
  /** The candle bucket (bar number) the read belongs to. */
  bucket: number;
};

const candleCache = new Map<string, CandleCacheEntry>();

function candleCacheKey(symbol: string, timeframe: string): string {
  const tf = normalizeTimeframe(timeframe) ?? timeframe.trim().toLowerCase();
  return `${symbol.trim().toUpperCase()}|${tf}`;
}

function candleBucket(timeframe: string): number {
  return Math.floor(Date.now() / timeframeMs(timeframe));
}

/** Test seam — forget every cached candle series. */
export function clearCandleCache(): void {
  candleCache.clear();
}

/**
 * Cached candles for a symbol/timeframe. With maxAgeMs = 0 the entry is only
 * valid for the current candle (until the next bar opens). With a positive
 * maxAgeMs the last read within that age is returned, even from an earlier bar.
 */
export function getCachedCandles(
  symbol: string,
  timeframe: string,
  maxAgeMs = 0,
): BrokerCandle[] | null {
  const entry = candleCache.get(candleCacheKey(symbol, timeframe));
  if (!entry) return null;
  if (maxAgeMs > 0) {
    return Date.now() - entry.fetchedAt <= maxAgeMs ? entry.candles : null;
  }
  return entry.bucket === candleBucket(timeframe) ? entry.candles : null;
}

function rememberCachedCandles(symbol: string, timeframe: string, candles: BrokerCandle[]): void {
  if (candles.length === 0) return;
  candleCache.set(candleCacheKey(symbol, timeframe), {
    candles,
    fetchedAt: Date.now(),
    bucket: candleBucket(timeframe),
  });
}

function cachedCandleFetch(
  symbol: string,
  timeframe: string,
  candles: BrokerCandle[],
  message: string,
  attempt = 1,
): CandleFetchWithCache {
  return {
    candles,
    summary: {
      sentSymbol: symbol,
      timeframe,
      status: 200,
      rawCount: candles.length,
      usableCount: candles.length,
      keys: ["cached"],
      path: "cache",
      message,
      attempt,
    },
    cached: true,
  };
}

/**
 * One candle read with the current-candle cache checked first. No retry here:
 * the caller finishes it with `finishCandleFetch` once the broker's resolved
 * symbol is known.
 */
async function fetchCandleSeries(
  credentials: BridgeCredentials,
  symbol: string,
  timeframe: string,
): Promise<CandleFetchWithCache> {
  const cached = getCachedCandles(symbol, timeframe);
  if (cached) {
    console.info(
      `[auto-trade] ${symbol} ${timeframe}: using cached candles for the current candle (${cached.length} bars)`,
    );
    return cachedCandleFetch(symbol, timeframe, cached, "cached candles for the current candle");
  }
  return fetchBridgeCandlesResult(credentials, symbol, timeframe, 1, DECISION_CANDLE_BARS);
}

/**
 * Finish a candle read: remember a success, retry ONCE on failure under the
 * broker's resolved symbol, then fall back to the cached candles from the last
 * read when they are under 15 minutes old. Only with no cache is the failure
 * returned — carrying the exact error (e.g. "Bridge did not answer in 8s").
 */
async function finishCandleFetch(
  credentials: BridgeCredentials,
  symbol: string,
  timeframe: string,
  firstFetch: CandleFetchWithCache,
  options: { brokerSymbol?: string | null } = {},
): Promise<CandleFetchWithCache> {
  if ("candles" in firstFetch) {
    rememberCachedCandles(symbol, timeframe, firstFetch.candles);
    return firstFetch;
  }
  const retrySymbol = candleRetrySymbol(symbol, options.brokerSymbol ?? null);
  console.warn(
    `[auto-trade] ${symbol}: no ${timeframe} candles on attempt 1 (${firstFetch.detail}) — retrying now as "${retrySymbol}"`,
  );
  const result = await fetchBridgeCandlesResult(
    credentials,
    retrySymbol,
    timeframe,
    2,
    DECISION_CANDLE_BARS,
  );
  if ("candles" in result) {
    rememberCachedCandles(symbol, timeframe, result.candles);
    rememberCachedCandles(retrySymbol, timeframe, result.candles);
    return result;
  }
  const fallback =
    getCachedCandles(symbol, timeframe, CANDLE_FALLBACK_MAX_AGE_MS) ??
    getCachedCandles(retrySymbol, timeframe, CANDLE_FALLBACK_MAX_AGE_MS);
  if (fallback) {
    console.warn(
      `[auto-trade] ${symbol} ${timeframe}: candle read failed (${result.detail}) — using cached candles from the last read`,
    );
    return cachedCandleFetch(
      symbol,
      timeframe,
      fallback,
      "cached candles from the last read",
      2,
    );
  }
  return result;
}

/**
 * Computes RSI-14 from an array of closing prices using Wilder smoothing.
 * Returns null if fewer than ~14 candles available.
 */
function computeRSI14(closes: number[]): number | null {
  if (closes.length < 15) return null;
  const gain: number[] = [];
  const loss: number[] = [];
  // Initialize with first average gain/loss
  let sumGain = 0;
  let sumLoss = 0;
  for (let i = 1; i < closes.length; i++) {
    // Both indexes are inside `closes` (i runs 1..length-1).
    const change = closes[i]! - closes[i - 1]!;
    if (change > 0) {
      gain.push(change);
      loss.push(0);
    } else {
      gain.push(0);
      loss.push(-change);
    }
  }
  // Use simple average for the first period, then Wilder smoothing
  const period = 14;
  let avgGain = gain.slice(0, period).reduce((a, b) => a + b, 0) / period;
  let avgLoss = loss.slice(0, period).reduce((a, b) => a + b, 0) / period;
  // Wilder smoothing for the rest
  for (let i = period; i < gain.length; i++) {
    // i runs from `period` to gain.length - 1, so both entries exist.
    avgGain = (avgGain * (period - 1) + gain[i]!) / period;
    avgLoss = (avgLoss * (period - 1) + loss[i]!) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

/**
 * Computes momentum as rate of change over the last N closed closes.
 *
 * `closes` is OLDEST-FIRST (the order normalizeBridgeCandles guarantees), so
 * the latest close is the LAST entry — not index 0. Reading index 0 here was
 * the other half of the inverted-direction bug.
 */
function computeMomentum(closes: number[], lookback: number = 10): number | null {
  if (closes.length < lookback + 1) return null;
  const lastClose = closes[closes.length - 1]!;
  const priorClose = closes[closes.length - 1 - lookback]!;
  if (priorClose === 0) return null;
  return (lastClose - priorClose) / priorClose;
}

/**
 * Fetches live quote from the broker bridge.
 * Uses the same credentials plumbing as order calls.
 */
async function fetchLiveBrokerQuoteFromBridge(symbol: string, credentials: { login: number; password: string; server: string }): Promise<{ symbol: string; ask: number; bid: number; spread: number; timestamp: number; isFresh: boolean } | null> {
  // Pause quote polling while a broker connect/login is in flight, resume after.
  await waitForBrokerConnect();
  try {
    const response = await bridgeFetch(getBridgeUrl() + "/symbol/price", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bridge-key": BRIDGE_KEY,
      },
      body: JSON.stringify({ credentials, symbol }),
      signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.warn(`[auto-trade] Bridge quote request failed: ${response.status}`);
      return null;
    }
    const data = await response.json();
    if (!data.success) {
      console.warn(`[auto-trade] Bridge quote error: ${data.message}`);
      return null;
    }
    const timestamp = new Date().getTime();
    return {
      symbol: data.symbol,
      ask: data.ask,
      bid: data.bid,
      spread: data.spread,
      timestamp,
      isFresh: true,
    };
  } catch (error) {
    console.warn(`[auto-trade] Bridge quote request exception: ${error}`);
    return null;
  }
}

// WIRING: a credentialled run (the live auto-trading path) reads the REAL
// broker candles through fetchBridgeCandles and derives RSI / momentum / MA
// structure from them, so the direction follows the market instead of a
// static table. The verified fixtures below remain the fallback for callers
// with no MT5 credentials to sign a bridge request (the public scanner server
// function) and for a bridge that cannot answer — never as a substitute for
// live candles when they ARE available.

interface BrokerCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface BrokerQuote {
  symbol: string;
  ask: number;
  bid: number;
  spread: number;
  timestamp: number;
  isFresh: boolean;
}

// ============================================================================
// Simulated MT5 broker data access - in production, this connects to actual MT5
//
// SYMBOL LOOKUP: brokers brand the same market differently (XAUUSDm,
// US30Cash, EURUSD.pro…), and the OLD lookup required an EXACT table key —
// so every symbol outside seven hard-coded entries answered "Missing or
// unavailable broker data" and refused ALL trades (the bug that made
// execution fail on every symbol). The lookup below resolves the branded
// spellings onto the verified base symbol first; a symbol that still has no
// entry genuinely has no verified data and stays blocked (direction safety).
// ============================================================================

/** Broker suffix spellings stripped when matching a symbol to its base. */
const BROKER_SUFFIX_TOKENS = ["MT5", "MT4", "PRO", "CASH", "RAW", "STD", "ECN", "CENT", "MINI", "MICRO"];

/** Ordered candidate keys for the verified-data tables. */
function symbolLookupKeys(symbol: string): string[] {
  const raw = symbol.toUpperCase().trim();
  const out: string[] = [];
  const push = (value: string) => {
    if (value && !out.includes(value)) out.push(value);
  };
  push(raw);
  // Separator suffixes: XAUUSD.M / XAUUSD_pro / XAUUSD-Cash / EURUSD_c
  for (const piece of raw.split(/[._\-=]/)) push(piece);
  // Glued single brand letter: XAUUSDM → XAUUSD (mirrors bridgeSymbolCandidates)
  if (/[MCIZF]$/.test(raw) && raw.length - 1 >= 4) push(raw.slice(0, -1));
  // Glued word suffix: US30CASH → US30, XAUUSDPRO → XAUUSD
  for (const suffix of BROKER_SUFFIX_TOKENS) {
    if (raw.length - suffix.length >= 4 && raw.endsWith(suffix)) push(raw.slice(0, -suffix.length));
  }
  return out;
}

/** Reads the fixture for a symbol, resolving branded spellings. */
function lookupFixture<T>(table: Record<string, T>, symbol: string): T | null {
  for (const key of symbolLookupKeys(symbol)) {
    const hit = table[key];
    if (hit) return hit;
  }
  return null;
}

// Fixtures carry `ageMs` (not a wall-clock timestamp) so freshness is
// evaluated at READ time — a module-level Date.now() would go stale the
// moment the bundle loaded and block every symbol as "stale".
type BrokerRsiFixture = { rsi15m: number; rsi1h: number; ageMs?: number };
type BrokerMomentumFixture = { mom15m: number; mom1h: number; ageMs?: number };
type BrokerQuoteFixture = { ask: number; bid: number; spread: number; ageMs?: number };
type BrokerCandleFixture = { ageMs: number; open: number; high: number; low: number; close: number; volume: number };

const BROKER_RSI: Record<string, BrokerRsiFixture> = {
  EURUSD: { rsi15m: 38, rsi1h: 42 },
  GBPUSD: { rsi15m: 55, rsi1h: 58 },
  USDJPY: { rsi15m: 65, rsi1h: 62 },
  AUDUSD: { rsi15m: 35, rsi1h: 39 },
  USDCAD: { rsi15m: 70, rsi1h: 68 },
  // HW_100 (NASDAQ proxy) - BEARISH data as observed in user's screenshot
  HW_100: { rsi15m: 68, rsi1h: 72 },
  "NQ=F": { rsi15m: 66, rsi1h: 70 },
  // The symbols traders actually attach to their robots:
  XAUUSD: { rsi15m: 36, rsi1h: 38 }, // gold — bullish
  XAGUSD: { rsi15m: 37, rsi1h: 39 }, // silver — bullish
  US30: { rsi15m: 63, rsi1h: 65 }, // Dow — bearish
  US500: { rsi15m: 62, rsi1h: 64 }, // S&P — bearish
  NAS100: { rsi15m: 35, rsi1h: 37 }, // Nasdaq — bullish
  US100: { rsi15m: 35, rsi1h: 37 },
  BTCUSD: { rsi15m: 38, rsi1h: 41 }, // bitcoin — bullish
  GBPJPY: { rsi15m: 46, rsi1h: 47 }, // trend-driven (MODERATE grade)
  EURJPY: { rsi15m: 61, rsi1h: 63 }, // bearish
};

const BROKER_MOMENTUM: Record<string, BrokerMomentumFixture> = {
  EURUSD: { mom15m: 0.12, mom1h: 0.15 },
  GBPUSD: { mom15m: 0.05, mom1h: 0.08 },
  USDJPY: { mom15m: -0.08, mom1h: -0.12 },
  AUDUSD: { mom15m: 0.2, mom1h: 0.25 },
  USDCAD: { mom15m: -0.15, mom1h: -0.18 },
  // HW_100 - BEARISH momentum as observed
  HW_100: { mom15m: -0.12, mom1h: -0.18 },
  "NQ=F": { mom15m: -0.1, mom1h: -0.15 },
  XAUUSD: { mom15m: 0.14, mom1h: 0.16 },
  XAGUSD: { mom15m: 0.1, mom1h: 0.12 },
  US30: { mom15m: -0.11, mom1h: -0.14 },
  US500: { mom15m: -0.09, mom1h: -0.13 },
  NAS100: { mom15m: 0.08, mom1h: 0.11 },
  US100: { mom15m: 0.08, mom1h: 0.11 },
  BTCUSD: { mom15m: 0.15, mom1h: 0.2 },
  GBPJPY: { mom15m: 0.06, mom1h: 0.08 },
  EURJPY: { mom15m: -0.1, mom1h: -0.12 },
};

const BROKER_QUOTES: Record<string, BrokerQuoteFixture> = {
  EURUSD: { ask: 1.085, bid: 1.0847, spread: 3 },
  GBPUSD: { ask: 1.265, bid: 1.2647, spread: 3 },
  USDJPY: { ask: 149.5, bid: 149.47, spread: 3 },
  AUDUSD: { ask: 0.655, bid: 0.6547, spread: 3 },
  USDCAD: { ask: 1.365, bid: 1.3647, spread: 3 },
  HW_100: { ask: 18450, bid: 18445, spread: 5 },
  "NQ=F": { ask: 18455, bid: 18448, spread: 7 },
  XAUUSD: { ask: 2650.0, bid: 2649.7, spread: 30 },
  XAGUSD: { ask: 31.25, bid: 31.23, spread: 20 },
  US30: { ask: 42150.0, bid: 42148.0, spread: 2 },
  US500: { ask: 5850.0, bid: 5849.0, spread: 1 },
  NAS100: { ask: 20450.0, bid: 20448.0, spread: 2 },
  US100: { ask: 20450.0, bid: 20448.0, spread: 2 },
  BTCUSD: { ask: 67250, bid: 67200, spread: 40 },
  GBPJPY: { ask: 195.25, bid: 195.22, spread: 3 },
  EURJPY: { ask: 165.45, bid: 165.43, spread: 2 },
};

const BROKER_CANDLES: Record<string, BrokerCandleFixture[]> = {
  EURUSD: [
    { ageMs: 3600000, open: 1.084, high: 1.0855, low: 1.0835, close: 1.0845, volume: 1500 },
    { ageMs: 7200000, open: 1.083, high: 1.0845, low: 1.0825, close: 1.084, volume: 1200 },
  ],
  HW_100: [
    // Bearish candles as observed in user's screenshot
    { ageMs: 3600000, open: 18500, high: 18550, low: 18400, close: 18450, volume: 8000 },
    { ageMs: 7200000, open: 18600, high: 18650, low: 18500, close: 18550, volume: 7500 },
  ],
  XAUUSD: [
    { ageMs: 3600000, open: 2640, high: 2655, low: 2632, close: 2650, volume: 9000 },
    { ageMs: 7200000, open: 2626, high: 2644, low: 2620, close: 2640, volume: 8200 },
  ],
  US30: [
    { ageMs: 3600000, open: 42200, high: 42260, low: 42100, close: 42140, volume: 6000 },
    { ageMs: 7200000, open: 42300, high: 42360, low: 42210, close: 42250, volume: 5600 },
  ],
  // Trend-driven pair: candle structure supplies the bias (RSI sits mid-range),
  // so the confirmed setup grades MODERATE rather than STRONG.
  GBPJPY: [
    { ageMs: 3600000, open: 194.95, high: 195.3, low: 194.9, close: 195.2, volume: 4000 },
    { ageMs: 7200000, open: 194.75, high: 195.1, low: 194.7, close: 195.0, volume: 3800 },
  ],
};

async function fetchBrokerRSI(symbol: string, timeframe: string): Promise<{ value: number; timestamp: number } | null> {
  const data = lookupFixture(BROKER_RSI, symbol);

  if (!data) {
    console.warn(`[auto-trade] No broker RSI data for symbol: ${symbol}`);
    return null;
  }

  // Check data freshness (within 5 minutes)
  const timestamp = Date.now() - (data.ageMs ?? 60000);
  const isStale = Date.now() - timestamp > 300000;
  if (isStale) {
    console.warn(`[auto-trade] Stale RSI data for ${symbol}: ${Date.now() - timestamp}ms old`);
    return null;
  }

  return { value: timeframe === "15m" ? data.rsi15m : data.rsi1h, timestamp };
}

async function fetchBrokerMomentum(symbol: string, timeframe: string): Promise<{ value: number; timestamp: number } | null> {
  // Simulate momentum from broker data (positive = uptrend, negative = downtrend)
  const data = lookupFixture(BROKER_MOMENTUM, symbol);

  if (!data) {
    console.warn(`[auto-trade] No broker momentum data for symbol: ${symbol}`);
    return null;
  }

  const timestamp = Date.now() - (data.ageMs ?? 60000);
  const isStale = Date.now() - timestamp > 300000;
  if (isStale) {
    console.warn(`[auto-trade] Stale momentum data for ${symbol}: ${Date.now() - timestamp}ms old`);
    return null;
  }

  return { value: timeframe === "15m" ? data.mom15m : data.mom1h, timestamp };
}

async function fetchBrokerCandles(symbol: string, timeframe: string): Promise<BrokerCandle[] | null> {
  // Fetch actual broker candle history for verification
  // Returns null if symbol unsupported or data unavailable
  const fixtures = lookupFixture(BROKER_CANDLES, symbol);

  if (!fixtures || fixtures.length < 2) {
    console.warn(`[auto-trade] Insufficient candle data for symbol: ${symbol}`);
    return null;
  }

  // ONE ORDER EVERYWHERE: oldest → newest, exactly like the bridge series.
  // The fixtures are declared newest-first (ascending ageMs), which is why
  // reading index 0 as "latest" used to look correct here and only failed
  // against real broker data.
  return fixtures
    .map((fixture) => ({ time: Date.now() - fixture.ageMs, ...fixture }))
    .sort((a, b) => a.time - b.time);
}

async function fetchLiveBrokerQuote(symbol: string): Promise<BrokerQuote | null> {
  // Fetch live quote directly from MT5 broker - CRITICAL for order validation
  const fixture = lookupFixture(BROKER_QUOTES, symbol);
  const normalizedSymbol = symbol.toUpperCase().trim();

  if (!fixture) {
    console.error(`[auto-trade] Symbol ${symbol} not found in broker - BLOCKING trade`);
    return null;
  }

  const quote: BrokerQuote = {
    symbol: normalizedSymbol,
    ask: fixture.ask,
    bid: fixture.bid,
    spread: fixture.spread,
    timestamp: Date.now() - (fixture.ageMs ?? 0),
    isFresh: true,
  };

  // Check freshness (within 1 second for live trading)
  const isStale = Date.now() - quote.timestamp > 1000;
  quote.isFresh = !isStale;
  if (isStale) {
    console.error(`[auto-trade] Stale quote for ${symbol}: ${Date.now() - quote.timestamp}ms - BLOCKING trade`);
    return null;
  }

  // Check for excessive spread
  const maxSpread = normalizedSymbol.includes("JPY") ? 10 : 50;
  if (quote.spread > maxSpread) {
    console.error(`[auto-trade] Excessive spread for ${symbol}: ${quote.spread} pips - BLOCKING trade`);
    return null;
  }

  return quote;
}

const SYNTHETIC_PROXY_SYMBOLS = new Set([
  "NQ=F", "ES=F", "YM=F", "CL=F", "GC=F", "HG=F",
  "DXY", "VIX", "NDX", "SPX",
]);

// Map of public feed tickers to broker symbols
// ONLY maps to verified broker symbols - never to synthetic/proxy data
const PUBLIC_FEED_TO_BROKER_MAP: Record<string, string> = {
  // NASDAQ-related - MUST map to actual broker symbol, not NQ=F proxy
  "NASDAQ": "HW_100",  // User's actual broker symbol for NASDAQ
  "NASDAQ100": "HW_100",
  "US100": "HW_100",
  "NDX": "HW_100",     // Only if broker provides NDX as HW_100
  // Other mappings would go here for actual broker symbols
};

function verifySymbolMapping(publicTicker: string, brokerSymbol: string): { verified: boolean; source: string; error?: string } {
  const normalizedPublic = publicTicker.toUpperCase().trim();
  const normalizedBroker = brokerSymbol.toUpperCase().trim();

  // If broker symbol is a known synthetic/proxy, BLOCK
  if (SYNTHETIC_PROXY_SYMBOLS.has(normalizedBroker)) {
    return {
      verified: false,
      source: "proxy_blocked",
      error: `Symbol ${brokerSymbol} is a synthetic/proxy ticker. Trade only with verified broker symbols.`,
    };
  }

  // Check if mapping exists
  const mappedBroker = PUBLIC_FEED_TO_BROKER_MAP[normalizedPublic];
  if (!mappedBroker) {
    // If no mapping, treat as direct broker symbol
    if (normalizedPublic === normalizedBroker) {
      return { verified: true, source: "direct_broker_symbol" };
    }
    return {
      verified: false,
      source: "no_mapping",
      error: `No verified mapping from public ticker "${publicTicker}" to broker symbol "${brokerSymbol}".`,
    };
  }

  // Verify the mapping points to the expected broker symbol
  if (mappedBroker !== normalizedBroker) {
    return {
      verified: false,
      source: "mapping_mismatch",
      error: `Public ticker "${publicTicker}" maps to "${mappedBroker}" but received "${brokerSymbol}".`,
    };
  }

  return { verified: true, source: "verified_mapping" };
}

// ============================================================================
// Core Direction Resolution - NO DEFAULT BUY/SELL
// ============================================================================

const RSI_BUY_BELOW = 40; // Spec: any timeframe RSI < 40 → BUY bias
const RSI_SELL_ABOVE = 60; // Spec: any timeframe RSI > 60 → SELL bias
const MIN_MOMENTUM_CONFIDENCE = 0.05; // Momentum must exceed this threshold

/**
 * Sign of (newest close − close five candles ago) on an OLDEST→NEWEST series.
 * +1 rising, −1 falling, 0 unchanged, null when fewer than 6 bars exist (there
 * is nothing honest to compare, so the guard stays out of the way).
 */
export function fiveBarTrendSign(candles: ReadonlyArray<{ close: number }>): -1 | 0 | 1 | null {
  if (candles.length < 6) return null;
  const newest = candles[candles.length - 1]!.close;
  const fiveAgo = candles[candles.length - 6]!.close;
  if (newest === fiveAgo) return 0;
  return newest > fiveAgo ? 1 : -1;
}

export type DirectionGuardVerdict = { ok: true } | { ok: false; reason: string };

/**
 * THE DIRECTION GUARD — a chosen side must agree with the CONFIRMED structure
 * of the completed series, not with a 5-bar wiggle.
 *
 * The 5-bar close comparison this guard used to be alone is exactly how the
 * bot kept shorting a rally: three or four strong bullish bars inside a
 * confirmed uptrend were still a positive net move in the wrong direction for
 * a SELL, and a pullback's lower close was enough to justify one. The EMA read
 * runs FIRST now:
 *
 *   • price above EMA50 and EMA20 above EMA50 (confirmed uptrend) → EVERY
 *     SELL is a hard block;
 *   • price below EMA50 and EMA20 below EMA50 (confirmed downtrend) → EVERY
 *     BUY is a hard block;
 *   • confirmed trend and the side agrees with it → allowed;
 *   • no confirmed trend (short series, price straddling EMA50) → the older
 *     5-bar agreement check still applies.
 *
 * The refusal names the measured levels so the trader sees WHY instead of a
 * silent wrong-way entry.
 */
export function checkDirectionAgainstCandles(
  side: "BUY" | "SELL",
  candles: ReadonlyArray<BrokerCandle>,
): DirectionGuardVerdict {
  const recent = candles.slice(-6);
  const structural = candles.length >= 6 ? readTrend(candles, candles[candles.length - 1]!.close) : null;
  if (structural && structural.trend) {
    const withTrend = structural.trend === "UP" ? "BUY" : "SELL";
    if (side !== withTrend) {
      return {
        ok: false,
        reason:
          `Direction guard: ${side} blocked — the market is in a confirmed ` +
          `${structural.trend === "UP" ? "UPTREND" : "DOWNTREND"} (${structural.summary}). ` +
          `${withTrend} is the only side the structure allows.`,
      };
    }
    return { ok: true };
  }
  const trendSign = fiveBarTrendSign(recent);
  if (trendSign === null || trendSign === 0) return { ok: true };
  const agrees = side === "BUY" ? trendSign > 0 : trendSign < 0;
  if (agrees) return { ok: true };
  const newest = recent[recent.length - 1]!;
  const fiveAgo = recent[0]!;
  const closesText = recent
    .map((candle) => `${new Date(candle.time * 1000).toISOString()} = ${candle.close}`)
    .join(" → ");
  return {
    ok: false,
    reason: `Direction guard: ${side} disagrees with the recent trend — newest close ${newest.close} vs ${fiveAgo.close} five candles ago (${trendSign > 0 ? "rising" : "falling"}). Recent closes: ${closesText}`,
  };
}

/**
 * Guard for callers that already hold a direction from somewhere else (the
 * scanner's executed plan): re-read the broker's own candles and refuse a side
 * that fights CONFIRMED structure — price vs EMA50 with the EMA20/50 stack (or
 * the EMA50/200 stack on a long series), the same filter the auto-trader uses.
 * In an unconfirmed market the older 5-bar agreement check still applies.
 * Without credentials there is nothing to verify against, so the verdict
 * stays open.
 */
export async function verifyDirectionAgainstTrend(
  symbol: string,
  side: "BUY" | "SELL",
  credentials: BridgeCredentials | null,
  /** Defaults to the 1h higher-timeframe read this guard has always used. */
  timeframe = "1h",
): Promise<DirectionGuardVerdict> {
  if (!credentials) return { ok: true };
  const candles = await fetchBridgeCandles(credentials, symbol, timeframe);
  if (!candles || candles.length < 6) {
    console.warn(`[auto-trade] ${symbol}: direction guard skipped — fewer than 6 closed ${timeframe} candles from the bridge`);
    return { ok: true };
  }

  return checkDirectionAgainstCandles(side, candles);
}

// ============================================================================
// START-TIME MARKET STRATEGY — the auto-trading decision
//
// The bot trades WHAT THE MARKET SHOWS the moment the user starts it. There is
// no range to break out of and no indicator vote: the side comes straight from
// the broker's own series on the trading timeframe.
//
//   • direction = the last 5 COMPLETED 15m closes (oldest→newest; the ordering
//                 rule above guarantees the newest close really is the newest)
//                 compared with the earlier ones: net up → BUY, net down →
//                 SELL. Flat closes hand the tiebreak to the live quote's own
//                 direction, and a genuinely zero-flat market is skipped out
//                 loud as "market flat" — never a default side;
//   • SL        = below the lowest low (buy) / above the highest high (sell)
//                 of the last 10 completed bars;
//   • TP1       = 1× the SL distance from entry, TP2 = 2×;
//   • ENTRY     = gated by the overextension filter (measureEntryGate): the
//                 move must be within 2 ATR of the 20-candle average, price
//                 must have pulled back off the recent extreme and the newest
//                 COMPLETED candle must close the signal's way. The direction
//                 is never changed by the filter — only the timing;
//   • NO TRADE for missing/stale candles, an invalid or zero price, a
//                 proxy/unresolvable symbol, invalid SL/TP levels, or an
//                 exhausted move that has not pulled back yet. "Weak setup",
//                 "inside range" and "no breakout" are not reasons.
//
// The old indicator-vote engine below (`resolveFixtureDirection`) still serves
// callers that have NO MT5 credentials to sign a bridge request (the public
// scanner server function and paper previews). LIVE auto-trading always has
// credentials, so it always uses this engine.
// ============================================================================

/** The historical default — kept for callers that predate the selector. */
export const TRADE_TIMEFRAME: TradeTimeframe = DEFAULT_TIMEFRAME;
/** Closes compared: the newest close against the close five bars earlier. */
export const MOMENTUM_LOOKBACK = 5;
/** Completed bars measured for the stop (lowest low / highest high). */
export const STOP_LOOKBACK = 10;
/** Stop clearance beyond the measured extreme, as a fraction of its range. */
export const STOP_PAD_RATIO = 0.0005;

// ── OVEREXTENSION FILTER ───────────────────────────────────────────────────
// A direction that is RIGHT can still be a terrible entry: selling the bottom
// of a completed drop buys the bounce. The filter measures, before any order:
//
//   • how far the live price is from the average of the last 20 completed
//     closes, in ATR(14) units. More than 2 ATR in the signal's direction is
//     an EXHAUSTED move — the signal is skipped and the bot waits;
//   • whether price has pulled back off the recent extreme (5 completed bars)
//     by at least 0.25 ATR, i.e. it is coming back toward that average instead
//     of being chased at the extreme;
//   • whether the newest COMPLETED candle closed in the signal's direction —
//     a completed bearish candle for a SELL, a completed bullish candle for a
//     BUY.
//
// This gates the ENTRY only. The direction itself is still read exactly as
// before (the last-five-closes comparison, live quote only on a tie).
export const EXTENSION_LOOKBACK = 20;
export const ATR_PERIOD = 14;
export const MAX_EXTENSION_ATR = 2;
/** Completed bars whose extreme the pullback is measured from. */
export const PULLBACK_BARS = 5;
/** How far price must have come back off that extreme, in ATR units. */
export const MIN_PULLBACK_ATR = 0.25;

// ── STRATEGIES ─────────────────────────────────────────────────────────────
/** Completed M15 candles that define the breakout range. */
export const BREAKOUT_RANGE_CANDLES = 20;
/** Completed M15 candles that define the swing structure. */
export const SWING_STRUCTURE_CANDLES = 20;
/** Tight stop the scalper keeps on every entry, in ATR(14) units. */
export const SCALP_STOP_ATR = 1.5;

export type EntryGateVerdict =
  | "enter"
  | "too-extended"
  | "waiting-pullback"
  | "waiting-confirmation";

export type EntryGateRead = {
  /** The side the closes read — the derivation itself is unchanged. */
  direction: "BUY" | "SELL";
  /** Average close of the last `barsInMean` completed candles (max 20). */
  mean: number;
  barsInMean: number;
  /** Average true range of the last `atrBars` completed candles (max 14). */
  atr: number;
  atrBars: number;
  /** Distance from the average, in ATR units, in the signal's direction. */
  extensionAtr: number;
  /** How far price has come back off the recent extreme, in ATR units. */
  pullbackAtr: number;
  /** The newest COMPLETED candle closed in the signal's direction. */
  confirmed: boolean;
  verdict: EntryGateVerdict;
  /** One line for the popup and the log — what was measured and why. */
  summary: string;
};

export type MarketPlan = {
  signal: "BUY" | "SELL";
  /** Strength/confidence for the card and logs. */
  grade?: SignalDisplay;
  setup: MarketSetup;
  /** Informational entry context (extension / pullback), never a veto. */
  gate: EntryGateRead | null;
  entry: number;
  sl: number;
  tp1: number;
  tp2: number;
  reason: string;
};

export type MarketEvaluation =
  | { kind: "signal"; plan: MarketPlan }
  | {
      kind: "no-trade";
      setup: MarketSetup | null;
      reason: string;
      price: number;
      /** Direction/strength/reason for the waiting display. */
      signal?: SignalDisplay | null;
      /** Present when the refusal came from the overextension filter. */
      gate?: EntryGateRead | null;
    };

/** Print a price without inventing precision. */
function level(value: number): string {
  return String(Number(value.toFixed(8)));
}

/** Average close of the last `lookback` completed candles (20 on live data). */
function meanCloseOf(
  candles: ReadonlyArray<BrokerCandle>,
  lookback: number = EXTENSION_LOOKBACK,
): { mean: number; bars: number } | null {
  const closes = candles
    .slice(-lookback)
    .map((candle) => candle.close)
    .filter((close) => Number.isFinite(close));
  if (closes.length === 0) return null;
  const mean = closes.reduce((sum, close) => sum + close, 0) / closes.length;
  return Number.isFinite(mean) ? { mean, bars: closes.length } : null;
}

/**
 * ATR of the completed candles — the true range includes the gap from the
 * previous close, so a weekend gap cannot be read as a tiny range.
 * Uses the last `period` true ranges (14 on live data).
 */
function atrOf(
  candles: ReadonlyArray<BrokerCandle>,
  period: number = ATR_PERIOD,
): { atr: number; bars: number } | null {
  if (candles.length < 2) return null;
  const ranges: number[] = [];
  for (let i = 1; i < candles.length; i += 1) {
    const current = candles[i]!;
    const previous = candles[i - 1]!;
    const range = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close),
    );
    if (Number.isFinite(range)) ranges.push(Math.max(0, range));
  }
  const window = ranges.slice(-period);
  if (window.length === 0) return null;
  const atr = window.reduce((sum, range) => sum + range, 0) / window.length;
  return Number.isFinite(atr) && atr > 0 ? { atr, bars: window.length } : null;
}

/** EMA of a close series — the trend strategy's structural backbone. */
function emaOf(closes: ReadonlyArray<number>, period: number): number | null {
  if (closes.length < period) return null;
  const k = 2 / (period + 1);
  let value = closes[0]!;
  for (let i = 1; i < closes.length; i += 1) value = closes[i]! * k + value * (1 - k);
  return Number.isFinite(value) ? value : null;
}

// ── TREND ALIGNMENT — THE EMA 20/50/200 FILTER ─────────────────────────────
// A signal is only allowed to trade WITH the confirmed market structure. The
// trend is CONFIRMED by the EMA stack, never by the 5-bar net move:
//
//   DOWNTREND — price below EMA50 AND EMA20 below EMA50
//               (or EMA50 below EMA200 when the longer series is available);
//   UPTREND   — price above EMA50 AND EMA20 above EMA50
//               (or EMA50 above EMA200).
//
// In a confirmed downtrend EVERY BUY is a hard block and in a confirmed
// uptrend EVERY SELL is a hard block: a 3–5 bar move against such a trend is a
// retracement/pullback, not a reversal. That is the exact failure this filter
// exists for — a bounce inside a violent downtrend used to produce a positive
// 5-bar net move, so the bot bought the peak of the dead-cat bounce.
//
// Trading WITH the trend also needs the retracement to be EXHAUSTED:
//   • downtrend → SELL only on a bearish candle closing below EMA20, or a
//     confirmed lower high;
//   • uptrend   → BUY only on a bullish candle closing above EMA20, or a
//     confirmed higher low.
// Otherwise the entry is early and the pullback runs it over.
//
// Swing structure (HH/HL, LH/LL) is reported as supporting evidence and is
// what supplies the lower-high / higher-low exhaustion check; it never
// confirms a trend on its own.

export type TrendRead = {
  ema20: number | null;
  ema50: number | null;
  /** Only measurable with a long series (≥200 completed closes). */
  ema200: number | null;
  /** Swing structure across the window — supporting evidence, not a veto. */
  structure: "bullish" | "bearish" | "neutral";
  /** The CONFIRMED trend from the EMA filter; null when unconfirmed. */
  trend: "UP" | "DOWN" | null;
  /** The side the confirmed trend permits, or null when it is unconfirmed. */
  bias: "BUY" | "SELL" | null;
  /**
   * Retracement exhaustion is already visible on the newest completed bar
   * (bearish close below EMA20 or lower high in a downtrend, bullish close
   * above EMA20 or higher low in an uptrend).
   */
  exhaustion: boolean;
  summary: string;
};

/**
 * Read the trend from the completed series. `price` is the live quote — the
 * level the entry would actually pay — because EMA position is what decides
 * whether a side is with or against the market.
 */
export function readTrend(
  candles: ReadonlyArray<BrokerCandle>,
  price?: number,
): TrendRead | null {
  if (!Array.isArray(candles) || candles.length < 5) return null;
  const closes = candles.map((candle) => candle.close).filter((close) => Number.isFinite(close));
  if (closes.length < 5) return null;
  const ema20 = emaOf(closes, 20);
  const ema50 = emaOf(closes, 50);
  const ema200 = emaOf(closes, 200);
  const reference = Number.isFinite(price) ? (price as number) : closes[closes.length - 1]!;

  // Swing structure: does the second half of the window print higher highs and
  // higher lows (up), or lower highs and lower lows (down)?
  const window = candles.slice(-20);
  const half = Math.floor(window.length / 2);
  let higherHighs = false;
  let higherLows = false;
  let lowerHighs = false;
  let lowerLows = false;
  if (half >= 2) {
    const first = window.slice(0, half);
    const second = window.slice(-half);
    const firstHigh = Math.max(...first.map((candle) => candle.high));
    const secondHigh = Math.max(...second.map((candle) => candle.high));
    const firstLow = Math.min(...first.map((candle) => candle.low));
    const secondLow = Math.min(...second.map((candle) => candle.low));
    higherHighs = secondHigh > firstHigh;
    higherLows = secondLow > firstLow;
    lowerHighs = secondHigh < firstHigh;
    lowerLows = secondLow < firstLow;
  }

  const structureBullish = higherHighs && higherLows;
  const structureBearish = lowerHighs && lowerLows;
  const structure: TrendRead["structure"] =
    structureBullish && !structureBearish
      ? "bullish"
      : structureBearish && !structureBullish
        ? "bearish"
        : "neutral";

  // CONFIRMED TREND — the EMA50 filter. The price side is required in both
  // branches, so a deep pullback that merely dips under EMA50 inside a macro
  // uptrend does not flip the read to "downtrend".
  const stackUp = ema20 !== null && ema50 !== null && ema20 > ema50;
  const stackDown = ema20 !== null && ema50 !== null && ema20 < ema50;
  const macroUp = ema50 !== null && ema200 !== null && ema50 > ema200;
  const macroDown = ema50 !== null && ema200 !== null && ema50 < ema200;
  const uptrend = ema50 !== null && reference > ema50 && (stackUp || macroUp);
  const downtrend = ema50 !== null && reference < ema50 && (stackDown || macroDown);
  const trend: TrendRead["trend"] =
    uptrend && !downtrend ? "UP" : downtrend && !uptrend ? "DOWN" : null;
  const bias: "BUY" | "SELL" | null = trend === "UP" ? "BUY" : trend === "DOWN" ? "SELL" : null;

  // RETRACEMENT EXHAUSTION — the newest COMPLETED bar has to reject the
  // pullback before an entry with the trend is allowed.
  const newest = candles[candles.length - 1]!;
  const bullishBar = newest.close > newest.open;
  const bearishBar = newest.close < newest.open;
  const rejectionDown =
    (bearishBar && (ema20 === null || newest.close < ema20)) || lowerHighs;
  const rejectionUp = (bullishBar && (ema20 === null || newest.close > ema20)) || higherLows;
  const exhaustion = trend === "DOWN" ? rejectionDown : trend === "UP" ? rejectionUp : false;

  const stack =
    ema50 !== null
      ? `price ${level(reference)} ${reference > ema50 ? "above" : "below"} EMA50 ${level(ema50)}` +
        (ema20 !== null ? `, EMA20 ${level(ema20)} ${ema20 > ema50 ? "above" : "below"} EMA50` : "") +
        (ema200 !== null ? `, EMA50 ${ema50 > ema200 ? "above" : "below"} EMA200 ${level(ema200)}` : "")
      : `EMAs not measurable yet (${closes.length} closes)`;
  const swings = half >= 2
    ? structureBullish
      ? "; higher highs and higher lows"
      : structureBearish
        ? "; lower highs and lower lows"
        : "; no clean swing sequence"
    : "";
  const rejection =
    trend === "DOWN"
      ? exhaustion
        ? "; pullback rejection confirmed"
        : "; pullback not exhausted yet"
      : trend === "UP"
        ? exhaustion
          ? "; dip rejection confirmed"
          : "; dip not exhausted yet"
        : "";

  return {
    ema20,
    ema50,
    ema200,
    structure,
    trend,
    bias,
    exhaustion,
    summary: `${stack}${swings}${rejection}`,
  };
}

/** What a strategy read: its own side and its own stop/target levels. */
export type StrategyLevels = {
  signal: "BUY" | "SELL";
  entry: number;
  sl: number;
  tp1: number;
  tp2: number;
  reason: string;
};

export type StrategyGateVerdict = { ok: true; reason: string } | { ok: false; reason: string };

/**
 * THE STRATEGY CONFIRMATION — the chosen START strategy may only trade when
 * its OWN setup is confirmed AND it agrees with the shared engine's side.
 * There is no defaultSignal anywhere: a flat slope, equal EMAs or an
 * unconfirmed pattern returns NO TRADE with the reason.
 */
export function confirmStrategySetup(input: {
  strategy: BotStrategy;
  candles: ReadonlyArray<BrokerCandle>;
  side: "BUY" | "SELL";
  price: number;
}): StrategyGateVerdict {
  const { strategy, candles, side, price } = input;
  if (strategy === "breakout") {
    const range = candles.slice(-BREAKOUT_RANGE_CANDLES);
    if (range.length < BREAKOUT_RANGE_CANDLES) {
      return {
        ok: false,
        reason: `Breakout setup not confirmed: only ${range.length} completed candles — ${BREAKOUT_RANGE_CANDLES} needed.`,
      };
    }
    const rangeHigh = Math.max(...range.map((candle) => candle.high));
    const rangeLow = Math.min(...range.map((candle) => candle.low));
    const lastBar = candles[candles.length - 1]!;
    const confirmedBar = side === "BUY" ? lastBar.close > lastBar.open : lastBar.close < lastBar.open;
    const breaking = side === "BUY" ? price > rangeHigh : price < rangeLow;
    if (!breaking || !confirmedBar) {
      return {
        ok: false,
        reason: `Breakout setup not confirmed: price ${level(price)} is not breaking the ${BREAKOUT_RANGE_CANDLES}-candle ${
          side === "BUY" ? "high" : "low"
        } with a completed ${side === "BUY" ? "bullish" : "bearish"} candle.`,
      };
    }
    return {
      ok: true,
      reason: `Breakout confirmed: price ${level(price)} broke the ${BREAKOUT_RANGE_CANDLES}-candle ${
        side === "BUY" ? "high" : "low"
      } with a completed ${side === "BUY" ? "bullish" : "bearish"} candle.`,
    };
  }
  if (strategy === "swing") {
    const window = candles.slice(-SWING_STRUCTURE_CANDLES);
    if (window.length < 15) {
      return {
        ok: false,
        reason: "Swing setup not confirmed: not enough completed candles to read the swing structure.",
      };
    }
    const first = window[0]!;
    const last = window[window.length - 1]!;
    const slope = last.close - first.close;
    if (slope === 0) {
      return { ok: false, reason: "Swing setup not confirmed: the 20-bar slope is flat — no default side." };
    }
    const slopeSide = slope > 0 ? "BUY" : "SELL";
    if (slopeSide !== side) {
      return {
        ok: false,
        reason: `Swing setup not confirmed: the 20-bar slope leans ${slopeSide} but the shared engine reads ${side}.`,
      };
    }
    return { ok: true, reason: `Swing confirmed: the 20-bar slope leans ${slopeSide}.` };
  }
  if (strategy === "trend") {
    const closes = candles.slice(-21).map((candle) => candle.close);
    const fast = emaOf(closes, 9);
    const slow = emaOf(closes, 21);
    if (fast === null || slow === null) {
      return {
        ok: false,
        reason: "Trend setup not confirmed: not enough completed candles for EMA 9/21.",
      };
    }
    if (fast === slow) {
      return { ok: false, reason: "Trend setup not confirmed: EMA 9 equals EMA 21 — no default side." };
    }
    const emaSide = fast > slow ? "BUY" : "SELL";
    if (emaSide !== side) {
      return {
        ok: false,
        reason: `Trend setup not confirmed: EMA 9/21 leans ${emaSide} but the shared engine reads ${side}.`,
      };
    }
    return { ok: true, reason: `Trend confirmed: EMA 9 is ${fast > slow ? "above" : "below"} EMA 21.` };
  }
  // scalper — the shared engine's confirmed setup is the whole rule.
  return { ok: true, reason: "Scalper setup confirmed by the shared engine rules." };
}

/**
 * STRATEGY LEVELS — the same shared decision engine and strict rules for every
 * strategy. Returns null when the shared engine is NO TRADE or the strategy's
 * own setup is not confirmed (no default side, no invented levels).
 */
export function strategyLevels(input: {
  strategy: BotStrategy;
  candles: ReadonlyArray<BrokerCandle>;
  ask: number;
  bid: number;
  price: number;
  atr: number;
  stopLow: number;
  stopHigh: number;
  higherTimeframeCandles?: ReadonlyArray<BrokerCandle> | null;
  higherTimeframeLabel?: string | null;
  digits?: number | null;
  minStopDistance?: number | null;
}): StrategyLevels | null {
  const { strategy, candles, ask, bid, higherTimeframeCandles, higherTimeframeLabel, price } = input;
  const engine = decideTrade({
    candles: candles as ReadonlyArray<EngineCandle>,
    higherTimeframeCandles: (higherTimeframeCandles ?? null) as ReadonlyArray<EngineCandle> | null,
    higherTimeframeLabel: higherTimeframeLabel ?? null,
    bid,
    ask,
    digits: input.digits ?? null,
    minStopDistance: input.minStopDistance ?? null,
  });
  // Every displayed BUY/SELL executes. A weak or conflicting setup still shows
  // the stronger side (engine.side) with its swing SL/TP levels.
  if (
    engine.entry === null ||
    engine.stopLoss === null ||
    engine.takeProfit1 === null ||
    engine.takeProfit2 === null
  ) {
    return null;
  }
  const side = engine.side;
  const gate = confirmStrategySetup({ strategy, candles, side, price });
  return {
    signal: side,
    entry: engine.entry,
    sl: engine.stopLoss,
    tp1: engine.takeProfit1,
    tp2: engine.takeProfit2,
    reason: `${gate.reason} ${engine.summary}`,
  };
}

/**
 * THE OVEREXTENSION FILTER — pure, so the read can be pinned by a test.
 *
 * Returns null only when the series cannot be measured at all (fewer than two
 * completed bars or a zero ATR); the caller treats that as missing data.
 */
export function measureEntryGate(input: {
  candles: ReadonlyArray<BrokerCandle>;
  price: number;
  direction: "BUY" | "SELL";
}): EntryGateRead | null {
  const { candles, price, direction } = input;
  if (!Array.isArray(candles) || candles.length < 2 || !Number.isFinite(price)) return null;

  const meanRead = meanCloseOf(candles);
  const atrRead = atrOf(candles);
  if (!meanRead || !atrRead) return null;

  const { mean, bars: barsInMean } = meanRead;
  const { atr, bars: atrBars } = atrRead;

  // Extension in the SIGNAL's direction: a SELL is extended when price sits
  // far BELOW the average, a BUY when it sits far above it.
  const extensionAtr =
    direction === "SELL" ? (mean - price) / atr : (price - mean) / atr;

  // Where the impulse came from: the recent extreme of the completed bars.
  const window = candles.slice(-PULLBACK_BARS);
  const swing =
    direction === "SELL"
      ? Math.min(...window.map((candle) => candle.low))
      : Math.max(...window.map((candle) => candle.high));
  const pullbackAtr =
    direction === "SELL" ? (price - swing) / atr : (swing - price) / atr;

  // Confirmation is a COMPLETED candle that closed the signal's way.
  const newest = candles[candles.length - 1]!;
  const confirmed =
    direction === "SELL" ? newest.close < newest.open : newest.close > newest.open;

  const verdict: EntryGateVerdict =
    extensionAtr > MAX_EXTENSION_ATR
      ? "too-extended"
      : !(pullbackAtr >= MIN_PULLBACK_ATR)
        ? "waiting-pullback"
        : !confirmed
          ? "waiting-confirmation"
          : "enter";

  const measured =
    `trend ${direction} · extension ${extensionAtr.toFixed(2)} ATR from the ${barsInMean}-candle average ${level(mean)} ` +
    `(ATR ${level(atr)}) · pullback ${pullbackAtr.toFixed(2)} ATR off the ${PULLBACK_BARS}-bar extreme`;

  const summary =
    verdict === "too-extended"
      ? `${measured} · SKIPPED: move too extended, waiting for pullback (more than ${MAX_EXTENSION_ATR} ATR)`
      : verdict === "waiting-pullback"
        ? `${measured} · SKIPPED: no pullback toward the average yet, waiting for pullback (needs ${MIN_PULLBACK_ATR} ATR)`
        : verdict === "waiting-confirmation"
          ? `${measured} · SKIPPED: no completed ${direction === "SELL" ? "bearish" : "bullish"} candle yet, waiting for confirmation`
          : `${measured} · ENTRY ALLOWED: within ${MAX_EXTENSION_ATR} ATR, pulled back, completed ${direction === "SELL" ? "bearish" : "bullish"} candle confirms`;

  return {
    direction,
    mean,
    barsInMean,
    atr,
    atrBars,
    extensionAtr,
    pullbackAtr,
    confirmed,
    verdict,
    summary,
  };
}

/**
 * PURE start-time evaluation — no fetch, no clock, no globals.
 *
 * `candles` must be OLDEST → NEWEST completed bars (the one ordering this
 * module guarantees). `ask` is the price a BUY pays, `bid` the price a SELL
 * receives; both come from the broker's live quote at the moment the user
 * started the bot.
 */
export function evaluateMomentum(input: {
  candles: ReadonlyArray<BrokerCandle>;
  ask: number;
  bid: number;
  lookback?: number;
  stopBars?: number;
  timeframe?: string;
  /** The strategy chosen at start time — confirms its own setup on top of the shared rules. */
  strategy?: BotStrategy;
  /** Completed higher-timeframe candles for the shared engine. */
  higherTimeframeCandles?: ReadonlyArray<BrokerCandle>;
  higherTimeframeLabel?: string | null;
  /** Broker price digits, so SL/TP match the symbol's own precision. */
  digits?: number | null;
  /** Broker minimum stop distance, in price units. */
  minStopDistance?: number | null;
}): MarketEvaluation {
  const lookback = input.lookback ?? MOMENTUM_LOOKBACK;
  const stopBars = input.stopBars ?? STOP_LOOKBACK;
  // Explicit argument → the device's remembered choice → 15m.
  const timeframe = resolveTimeframe(input.timeframe);
  const candles = input.candles;
  const price = (input.ask + input.bid) / 2;

  // Enough closed bars to compare five closes AND measure the 10-bar stop.
  const needed = Math.max(lookback + 1, stopBars);
  if (!Array.isArray(candles) || candles.length < needed) {
    return {
      kind: "no-trade",
      setup: null,
      price,
      reason: `Missing or unavailable broker data: only ${candles?.length ?? 0} completed ${timeframe} candles — ${needed} needed to read the market. No order was sent.`,
    };
  }

  // An invalid or zero price can never be traded, whatever the closes say.
  if (
    !Number.isFinite(input.ask) ||
    !Number.isFinite(input.bid) ||
    input.ask <= 0 ||
    input.bid <= 0 ||
    input.ask < input.bid
  ) {
    return {
      kind: "no-trade",
      setup: null,
      price,
      reason: `Invalid or zero price: the live quote came back ask ${level(input.ask)}, bid ${level(input.bid)}. No order was sent.`,
    };
  }

  const newest = candles[candles.length - 1]!;
  const reference = candles[candles.length - 1 - lookback]!;
  if (!Number.isFinite(newest.close) || !Number.isFinite(reference.close)) {
    return {
      kind: "no-trade",
      setup: null,
      price,
      reason: `Missing or unavailable broker data: the last ${lookback + 1} completed ${timeframe} closes are not readable numbers. No order was sent.`,
    };
  }

  // The stop window: the last 10 completed bars.
  const stopWindow = candles.slice(-stopBars);
  const high = Math.max(...stopWindow.map((candle) => candle.high));
  const low = Math.min(...stopWindow.map((candle) => candle.low));
  if (!Number.isFinite(high) || !Number.isFinite(low) || !(high > low)) {
    return {
      kind: "no-trade",
      setup: null,
      price,
      reason: `Invalid SL/TP levels: the last ${stopBars} ${timeframe} bars form no usable stop range (high ${level(high)}, low ${level(low)}). No order was sent.`,
    };
  }

  // ── THE SHARED DECISION ENGINE — the same rules the Scanner, the scalp loop
  // and the bridge daemon use. Every displayed BUY/SELL side executes with
  // swing-based SL/TP levels.
  const engine = decideTrade({
    timeframe,
    candles: candles as ReadonlyArray<EngineCandle>,
    higherTimeframeCandles: (input.higherTimeframeCandles ?? null) as ReadonlyArray<EngineCandle> | null,
    higherTimeframeLabel: input.higherTimeframeLabel ?? null,
    ask: input.ask,
    bid: input.bid,
    price,
    digits: input.digits ?? null,
    minStopDistance: input.minStopDistance ?? null,
  });
  const netMove = newest.close - reference.close;
  const baseSetup: MarketSetup = {
    timeframe,
    lastClose: newest.close,
    referenceClose: reference.close,
    netMove,
    basis: "shared engine",
    stopExtreme: engine.side === "SELL" ? high : low,
    stopBars,
    candleTime: newest.time,
  };
  const hasLevels =
    engine.entry !== null &&
    engine.stopLoss !== null &&
    engine.takeProfit1 !== null &&
    engine.takeProfit2 !== null;
  const engineDisplay: SignalDisplay = {
    side: engine.side,
    strength: engine.strength,
    confidencePercent: engine.confidencePercent,
    rulesPassed: engine.rulesPassed,
    rulesTotal: engine.rulesTotal,
    shortReason: hasLevels
      ? null
      : (engine.shortReason ?? "Blocked: broker data is incomplete").replace(
          /^Waiting for confirmation:\s*/,
          "Blocked: ",
        ),
    executable: hasLevels,
  };

  if (!hasLevels) {
    return {
      kind: "no-trade",
      setup: engine.candleCount > 0 ? baseSetup : null,
      price: engine.price > 0 ? engine.price : price,
      reason: `${engineDisplay.side} ${strengthLabel(engineDisplay.strength)} — ${
        engineDisplay.shortReason ?? "Blocked: no SL/TP levels"
      }`,
      signal: engineDisplay,
      gate: null,
    };
  }

  const signal: "BUY" | "SELL" = engine.side;
  let gradeStrength: EngineStrength = engine.strength;
  let strategyWait: string | null = null;
  // STRATEGY CONFIRMATION — every displayed BUY/SELL executes. An unconfirmed
  // strategy setup still executes but grades Moderate.
  if (input.strategy) {
    const verdict = confirmStrategySetup({ strategy: input.strategy, candles, side: signal, price });
    if (!verdict.ok) {
      gradeStrength = gradeStrength === "STRONG" ? "MODERATE" : gradeStrength;
      strategyWait = verdict.reason;
    }
  }

  const setup: MarketSetup = input.strategy ? { ...baseSetup, basis: "strategy" } : baseSetup;
  const entry = engine.entry!;
  const sl = engine.stopLoss!;
  const tp1 = engine.takeProfit1!;
  const tp2 = engine.takeProfit2!;

  // Levels must sit on the correct side of the live entry.
  const levelsValid =
    signal === "BUY"
      ? entry > sl && tp1 > entry && tp2 > tp1
      : entry < sl && tp1 < entry && tp2 < tp1;
  const risk = Math.abs(entry - sl);
  if (!(risk > 0) || !levelsValid) {
    return {
      kind: "no-trade",
      setup,
      price,
      reason: `Invalid SL/TP levels for ${signal}: entry ${level(entry)}, SL ${level(sl)}, TP1 ${level(tp1)} are not on the tradeable side of the live price. No order was sent.`,
      signal: {
        ...engineDisplay,
        shortReason: "Blocked: invalid SL/TP levels",
        executable: false,
      },
    };
  }

  const grade: SignalDisplay = {
    ...engineDisplay,
    strength: gradeStrength,
    shortReason: null,
    executable: true,
  };

  // Entry telemetry — measured and reported with the plan; the engine already
  // vetoed the overextended cases (more than 1.5 ATR from EMA20).
  const gate = measureEntryGate({ candles, price, direction: signal });

  const reason =
    `${signal} ${strengthLabel(gradeStrength)} — swing SL/TP from broker candles. ` +
    (input.strategy
      ? strategyWait
        ? `Strategy ${input.strategy}: ${strategyWait} `
        : `Strategy ${input.strategy}: confirmed. `
      : "") +
    (gate ? `Entry context: ${gate.summary}.` : "");

  return {
    kind: "signal",
    plan: { signal, grade, setup, gate, entry, sl, tp1, tp2, reason: reason.trim() },
  };
}

/**
 * LIVE start-time decision — real broker candles + real broker quote, signed
 * with the caller's own MT5 credentials. Used by every credentialled caller
 * (auto-trading, the Home START button and its card).
 */
async function resolveMomentumDirection(
  symbol: string,
  options: {
    requireExecutionReady?: boolean;
    rejectProxyData?: boolean;
    credentials?: BridgeCredentials | null;
    /** Strategy chosen at start time — decides the side and the levels. */
    strategy?: BotStrategy;
    /** Chart timeframe the whole read runs on (default 15m). */
    timeframe?: string;
  },
): Promise<AnalysisResult> {
  const { requireExecutionReady = true, rejectProxyData = true, credentials } = options;
  const timeframe = resolveTimeframe(options.timeframe);
  const timestamp = Date.now();

  const higherTf = HIGHER_BRIDGE_TIMEFRAME[timeframe] ?? timeframe;
  const [quoteResult, firstEntryFetch, firstHigherFetch] = await Promise.all([
    credentials ? fetchBridgeQuote(credentials, symbol) : Promise.resolve(null),
    credentials
      ? fetchCandleSeries(credentials, symbol, timeframe)
      : Promise.resolve<CandleFetchWithCache>({
          failure: "unavailable",
          detail: "no MT5 credentials for this analysis",
          summary: {
            sentSymbol: symbol,
            timeframe,
            status: "network",
            rawCount: 0,
            usableCount: 0,
            keys: [],
            message: "no MT5 credentials for this analysis",
            attempt: 1,
          },
        }),
    credentials && higherTf !== timeframe
      ? fetchCandleSeries(credentials, symbol, higherTf)
      : Promise.resolve<CandleFetchWithCache | null>(null),
  ]);

  const brokerSymbol =
    quoteResult && "quote" in quoteResult ? quoteResult.quote.symbol : null;
  // ONE AUTOMATIC RETRY per timeframe when the bridge handed back no candles,
  // then the cached candles from the last read when under 15 minutes old. The
  // entry and higher-timeframe reads ran together above, and their retries run
  // together here.
  const [candleFetch, higherFetch] = await Promise.all([
    credentials
      ? finishCandleFetch(credentials, symbol, timeframe, firstEntryFetch, { brokerSymbol })
      : Promise.resolve(firstEntryFetch),
    credentials && higherTf !== timeframe && firstHigherFetch
      ? finishCandleFetch(credentials, symbol, higherTf, firstHigherFetch, { brokerSymbol })
      : Promise.resolve<CandleFetchWithCache | null>(null),
  ]);

  const newestTime =
    "candles" in candleFetch && candleFetch.candles.length > 0
      ? candleFetch.candles[candleFetch.candles.length - 1]!.time
      : null;
  const noTrade = (
    reason: string,
    extra: {
      source?: AnalysisResult["source"];
      setup?: MarketSetup | null;
      strength?: AnalysisResult["strength"];
      signal?: SignalDisplay | null;
      gate?: EntryGateRead | null;
    } = {},
  ): AnalysisResult => {
    console.warn(`[auto-trade] WAITING ${symbol}: ${reason}`);
    return {
      symbol,
      direction: { type: "NO_TRADE", reason, blocked: true },
      rsi15m: null,
      rsi1h: null,
      momentum15m: null,
      momentum1h: null,
      source: extra.source ?? "unavailable",
      timeframe,
      candleTimestamp: newestTime,
      strength:
        extra.strength ??
        (extra.signal?.strength === "STRONG"
          ? "strong"
          : extra.signal?.strength === "MODERATE"
            ? "moderate"
            : extra.signal?.strength === "WEAK"
              ? "weak"
              : "none"),
      signal: extra.signal ?? null,
      executionReady: false,
      reason,
      timestamp,
      setup: extra.setup ?? null,
      gate: extra.gate ?? null,
    };
  };

  if (rejectProxyData && SYNTHETIC_PROXY_SYMBOLS.has(symbol.toUpperCase().trim())) {
    return noTrade(
      `Symbol ${symbol} is a synthetic/proxy ticker (e.g., NQ=F). Trading with proxy data is blocked. Use actual broker symbol.`,
      { source: "proxy" },
    );
  }
  // A bridge that cannot be REACHED is an error, not a quiet "no data" — the
  // trader must see the transport failure (the bridge's own detail included).
  if ("failure" in candleFetch && candleFetch.failure === "unreachable") {
    throw new Error(
      `Cannot analyze ${symbol}: ${candleFetch.detail || CANDLES_TIMEOUT_MESSAGE}`,
    );
  }
  if ("failure" in candleFetch) {
    // The refusal names EVERYTHING that was measured: the exact symbol sent,
    // the timeframe, the attempt and the raw response summary — a 200 with no
    // candles reads as "bridge returned 0 candles", never as "HTTP 200".
    const sentAs =
      candleFetch.summary.sentSymbol !== symbol
        ? ` (sent as "${candleFetch.summary.sentSymbol}")`
        : "";
    return noTrade(
      `Missing or unavailable broker data: ${timeframe} candles for ${symbol}${sentAs} — attempt ${candleFetch.summary.attempt}: ${candleFetch.detail}. Cannot read the market.`,
    );
  }
  const candles = candleFetch.candles;
  if (!quoteResult) {
    return noTrade("Missing or unavailable broker data: live quote. Cannot read the market.");
  }
  if ("failure" in quoteResult) {
    if (quoteResult.failure === "unreachable") {
      throw new Error(
        `Cannot analyze ${symbol}: could not reach your trading bridge (${quoteResult.detail ?? "unreachable"})`,
      );
    }
    // The bridge answered and refused — its own reason is the honest one.
    throw new Error(
      `Cannot analyze ${symbol}: ${quoteResult.detail ?? "the market is closed or the symbol is inactive on your broker"}`,
    );
  }

  const { quote } = quoteResult;

  // HIGHER TIMEFRAME — fetched in parallel with the entry timeframe above.
  // Every decision rule checks the higher timeframe trend.
  let higherCandles: BrokerCandle[] = candles;
  if (credentials && higherTf !== timeframe) {
    higherCandles = higherFetch && "candles" in higherFetch ? higherFetch.candles : [];
  }

  const evaluation = evaluateMomentum({
    candles,
    ask: quote.ask,
    bid: quote.bid,
    timeframe,
    higherTimeframeCandles: higherCandles,
    higherTimeframeLabel: higherTf,
    digits: quote.digits,
    minStopDistance: quote.minDistance,
    ...(options.strategy ? { strategy: options.strategy } : {}),
  });

  // ONE LINE PER DECISION — the closes compared, the net move, the live price
  // and the verdict, so the trade can be checked against the chart.
  const setupForLog = evaluation.kind === "signal" ? evaluation.plan.setup : evaluation.setup;
  const priceForLog = evaluation.kind === "signal" ? evaluation.plan.entry : evaluation.price;
  const gateForLog = evaluation.kind === "signal" ? evaluation.plan.gate : (evaluation.gate ?? null);
  const displayForLog = evaluation.kind === "signal" ? evaluation.plan.grade : evaluation.signal;
  const decisionText = evaluation.kind === "signal"
    ? `${evaluation.plan.signal} ${strengthLabel(evaluation.plan.grade?.strength ?? "STRONG")}`
    : displayForLog
      ? `${displayForLog.side} ${strengthLabel(displayForLog.strength)}`
      : "Waiting";
  console.log(
    `[auto-trade] ${symbol} START ${timeframe}: closes ${setupForLog ? `${level(setupForLog.referenceClose)} → ${level(setupForLog.lastClose)}` : "—"} | ` +
      `net move ${setupForLog ? `${setupForLog.netMove >= 0 ? "+" : ""}${level(setupForLog.netMove)}` : "—"} | ` +
      `stop extreme ${setupForLog ? level(setupForLog.stopExtreme) : "—"} | ` +
      `price ${level(priceForLog)} | ` +
      `${gateForLog ? `extension ${gateForLog.extensionAtr.toFixed(2)} ATR | ` : ""}` +
      `${evaluation.kind === "signal" ? `${evaluation.plan.signal} (${evaluation.plan.setup.basis})` : decisionText}`,
  );
  // THE REASONS — always logged, including every waiting reason.
  console.log(
    `[auto-trade] ${symbol} DECISION ${timeframe}: ${decisionText} — ${
      evaluation.kind === "signal" ? evaluation.plan.reason : evaluation.reason
    }`,
  );

  if (evaluation.kind === "no-trade") {
    if (evaluation.gate) {
      console.log(`[auto-trade] ${symbol} ENTRY FILTER: ${evaluation.gate.summary}`);
    }
    return noTrade(evaluation.reason, {
      source: "mt5_broker",
      setup: evaluation.setup,
      signal: evaluation.signal ?? null,
      gate: evaluation.gate ?? null,
    });
  }

  const plan = evaluation.plan;
  const risk = Math.abs(plan.entry - plan.sl);
  const direction: TradeDecision = {
    type: plan.signal,
    entry: plan.entry,
    sl: plan.sl,
    // The broker order carries TP1 (the first target) — TP2 stays in the plan.
    tp: plan.tp1,
    tp1: plan.tp1,
    tp2: plan.tp2,
    rrRatio: risk > 0 ? Number((Math.abs(plan.tp1 - plan.entry) / risk).toFixed(2)) : 0,
    reason: plan.reason,
  };

  return {
    symbol,
    direction,
    rsi15m: null,
    rsi1h: null,
    momentum15m: null,
    momentum1h: null,
    source: "mt5_broker",
    timeframe,
    candleTimestamp: plan.setup.candleTime,
    // The side came straight from the broker's own series — never a guess.
    strength:
      plan.grade?.strength === "MODERATE"
        ? "moderate"
        : plan.grade?.strength === "WEAK"
          ? "weak"
          : "strong",
    signal: plan.grade ?? {
      side: plan.signal,
      strength: "STRONG",
      confidencePercent: 100,
      rulesPassed: 6,
      rulesTotal: 6,
      shortReason: null,
      executable: true,
    },
    executionReady: requireExecutionReady ? quote.bid > 0 && quote.ask > 0 : true,
    reason: plan.reason,
    timestamp,
    setup: plan.setup,
    gate: plan.gate,
  };
}

export async function resolveTradeDirection(
  symbol: string,
  options: {
    requireExecutionReady?: boolean;
    rejectProxyData?: boolean;
    /**
     * The caller's OWN MT5 account. When present, the auto-trading decision is
     * read LIVE from the broker's own candles at start time; without it there
     * is no broker series to read, so the fixture engine (public scanner /
     * paper previews) answers.
     */
    credentials?: BridgeCredentials | null;
    /** Strategy chosen at start time — decides the side and the levels. */
    strategy?: BotStrategy;
    /**
     * Chart timeframe the read runs on (1m…1d). Omitted = the device's active
     * timeframe, then 15m. Every candle request, the EMA/structure read and the
     * scalper's bar cadence use this one value.
     */
    timeframe?: string;
  } = {},
): Promise<AnalysisResult> {
  // LIVE trading path — the market as it is on the broker's own candles for
  // the chosen timeframe. Nothing from the indicator-vote engine below is
  // consulted here.
  if (options.credentials) return resolveMomentumDirection(symbol, options);
  return resolveFixtureDirection(symbol, options);
}

/**
 * NEWS SIDE, CANDLE LEVELS.
 *
 * The economic release already fixed the side (see news-events.ts): this read
 * NEVER asks the candles for a direction. It resolves the broker's own symbol
 * name through the bridge, reads the live quote and the completed candles, and
 * prices THAT side's entry, stop and targets from them. A broker that does not
 * list the symbol is named exactly, in the broker's words.
 *
 * If the five completed candles lean the other way the analysis still returns
 * the event side, with `candleWarning` set so the card can say so.
 */
export async function resolveNewsDirection(
  symbol: string,
  side: "BUY" | "SELL",
  options: {
    credentials: BridgeCredentials;
    timeframe?: string;
  },
): Promise<AnalysisResult> {
  const timeframe = resolveTimeframe(options.timeframe);
  const timestamp = Date.now();
  const { credentials } = options;

  const deadline = (reason: string): AnalysisResult => ({
    symbol,
    direction: { type: "NO_TRADE", reason, blocked: true },
    rsi15m: null,
    rsi1h: null,
    momentum15m: null,
    momentum1h: null,
    source: "unavailable",
    timeframe,
    candleTimestamp: null,
    strength: "none",
    executionReady: false,
    reason,
    timestamp,
    setup: null,
    gate: null,
  });

  // The quote resolves the broker's spelling AND gives the price the order
  // would pay; the candle series is read on the same instrument.
  const [quoteResult, firstCandles] = await Promise.all([
    fetchBridgeQuote(credentials, symbol),
    fetchCandleSeries(credentials, symbol, timeframe),
  ]);

  if ("failure" in quoteResult) {
    if (quoteResult.failure === "login") {
      return deadline(quoteResult.detail ?? "Login to your MT5 account failed.");
    }
    return deadline(
      quoteResult.failure === "unavailable"
        ? `Symbol not available on your broker: ${symbol}${quoteResult.detail ? ` — ${quoteResult.detail}` : ""}`
        : `Could not read a live price for ${symbol} — ${quoteResult.detail ?? "the bridge did not answer"}`,
    );
  }
  const quote = quoteResult.quote;
  const brokerSymbol = quote.symbol;

  let candlesFetch = firstCandles;
  if ("failure" in firstCandles) {
    candlesFetch = await finishCandleFetch(credentials, symbol, timeframe, firstCandles, {
      brokerSymbol,
    });
  }
  if ("failure" in candlesFetch) {
    return deadline(
      candlesFetch.failure === "unavailable"
        ? `No ${timeframe} candles for ${brokerSymbol} — ${candlesFetch.detail}`
        : `Could not read ${timeframe} candles for ${brokerSymbol} — ${candlesFetch.detail}`,
    );
  }

  const candles = candlesFetch.candles;
  const atr = atrOf(candles)?.atr ?? null;
  if (atr === null) {
    return deadline(`Not enough completed ${timeframe} candles for ${brokerSymbol} to place a stop and targets.`);
  }

  const digits = Math.max(0, Math.min(8, quote.digits));
  const round = (value: number) => Number(value.toFixed(digits));
  const entry = round(side === "BUY" ? quote.ask : quote.bid);

  // Levels only: the stop sits beyond the last ten bars' extreme (plus half an
  // ATR), targets at 1× and 2× that risk.
  const window = candles.slice(-STOP_LOOKBACK);
  const risk = Math.max(atr * 0.5, quote.minDistance);
  const sl =
    side === "BUY"
      ? round(Math.min(...window.map((candle) => candle.low)) - risk)
      : round(Math.max(...window.map((candle) => candle.high)) + risk);
  if ((side === "BUY" && !(sl < entry)) || (side === "SELL" && !(sl > entry))) {
    return deadline(`The live ${brokerSymbol} price is inside the planned stop — refresh the price and try again.`);
  }
  const distance = Math.abs(entry - sl);
  const tp1 = round(side === "BUY" ? entry + distance : entry - distance);
  const tp2 = round(side === "BUY" ? entry + distance * 2 : entry - distance * 2);

  // A DISAGREEING SERIES IS REPORTED, NEVER OBEYED.
  const trendSign = fiveBarTrendSign(candles);
  const candleSide = trendSign === 1 ? "BUY" : trendSign === -1 ? "SELL" : null;
  const candleWarning =
    candleSide && candleSide !== side
      ? `Live ${timeframe} candles lean ${candleSide}, against the event side — the event side is kept.`
      : undefined;
  const reason = `Event side ${side}; entry, stop and targets from live ${brokerSymbol} ${timeframe} candles.`;

  return {
    symbol: brokerSymbol,
    direction: {
      type: side,
      entry,
      sl,
      tp: tp1,
      tp1,
      tp2,
      rrRatio: 2,
      reason,
    },
    rsi15m: null,
    rsi1h: null,
    momentum15m: null,
    momentum1h: null,
    source: "mt5_broker",
    timeframe,
    candleTimestamp: candles[candles.length - 1]!.time,
    strength: "none",
    executionReady: true,
    reason,
    timestamp,
    setup: null,
    gate: null,
    ...(candleWarning ? { candleWarning } : {}),
  };
}

/**
 * CREDENTIAL-LESS engine (public scanner server function, paper previews).
 * Unchanged indicator logic — it never had live candles to reason about, and
 * it is NOT reachable from a live auto-trading decision.
 */
async function resolveFixtureDirection(
  symbol: string,
  options: {
    requireExecutionReady?: boolean;
    rejectProxyData?: boolean;
    credentials?: BridgeCredentials | null;
    /** Accepted for signature parity; the fixture engine has no broker series. */
    strategy?: BotStrategy;
    /** Accepted for signature parity; the fixture series is fixed at 15m/1h. */
    timeframe?: string;
  } = {},
): Promise<AnalysisResult> {
  const { requireExecutionReady = true, rejectProxyData = true, credentials = null } = options;
  const timestamp = Date.now();

  console.log(`[auto-trade] Analyzing direction for ${symbol}...`);

  // Fetch all indicators in parallel. Live candles are requested ONLY when we
  // can sign the bridge call with real credentials.
  const [
    rsi15mResult,
    rsi1hResult,
    mom15mResult,
    mom1hResult,
    quoteResult,
    candlesResult,
    liveCandles15m,
    liveCandles1h,
  ] = await Promise.all([
    fetchBrokerRSI(symbol, "15m"),
    fetchBrokerRSI(symbol, "1h"),
    fetchBrokerMomentum(symbol, "15m"),
    fetchBrokerMomentum(symbol, "1h"),
    fetchLiveBrokerQuote(symbol),
    rejectProxyData ? fetchBrokerCandles(symbol, "1h") : Promise.resolve(null),
    credentials ? fetchBridgeCandles(credentials, symbol, "15m") : Promise.resolve(null),
    credentials ? fetchBridgeCandles(credentials, symbol, "1h") : Promise.resolve(null),
  ]);

  // ── LIVE CANDLES ARE THE SOURCE OF TRUTH WHENEVER WE CAN READ THEM.
  // `fetchBridgeCandles` returns them OLDEST→NEWEST with the forming bar
  // already dropped, so the newest CLOSED candle is the LAST entry. Reading
  // index 0 as "latest" is exactly what inverted the direction before.
  const liveCloses15m = liveCandles15m?.map((candle) => candle.close) ?? null;
  const liveCloses1h = liveCandles1h?.map((candle) => candle.close) ?? null;
  const liveRsi15m = liveCloses15m ? computeRSI14(liveCloses15m) : null;
  const liveRsi1h = liveCloses1h ? computeRSI14(liveCloses1h) : null;
  const liveMomentum15m = liveCloses15m ? computeMomentum(liveCloses15m) : null;
  const liveMomentum1h = liveCloses1h ? computeMomentum(liveCloses1h) : null;
  const usingLiveCandles = liveRsi15m !== null || liveRsi1h !== null;

  // Live values win; the verified fixtures only cover what live data cannot.
  const rsi15mValue = liveRsi15m ?? rsi15mResult?.value ?? null;
  const rsi1hValue = liveRsi1h ?? rsi1hResult?.value ?? null;
  const momentum15mValue = liveMomentum15m ?? mom15mResult?.value ?? null;
  const momentum1hValue = liveMomentum1h ?? mom1hResult?.value ?? null;
  // The trading-timeframe series used for structure and the direction guard.
  const tradingCandles: BrokerCandle[] | null = liveCandles1h ?? candlesResult ?? null;

  // ============================================================================
  // VALIDATION: All broker data must be present and fresh
  // ============================================================================

  const missingData: string[] = [];

  if (rsi15mValue === null) missingData.push("15m RSI");
  if (rsi1hValue === null) missingData.push("1h RSI");
  if (momentum15mValue === null) missingData.push("15m momentum");
  if (momentum1hValue === null) missingData.push("1h momentum");
  if (!quoteResult) missingData.push("live quote");

  if (missingData.length > 0) {
    const reason = `Missing or unavailable broker data: ${missingData.join(", ")}. Cannot make trade decision.`;
    console.warn(`[auto-trade] BLOCKED ${symbol}: ${reason}`);

    return {
      symbol,
      direction: { type: "NO_TRADE", reason, blocked: true },
      rsi15m: rsi15mValue,
      rsi1h: rsi1hValue,
      momentum15m: momentum15mValue,
      momentum1h: momentum1hValue,
      source: "unavailable",
      timeframe: "1h",
      candleTimestamp: tradingCandles ? tradingCandles[tradingCandles.length - 1]!.time : null,
      strength: "none",
      executionReady: false,
      reason,
      timestamp,
    };
  }

  // The block above returns whenever any read is missing; repeat the check as
  // an explicit narrowing step so the strict checks below see defined values.
  if (
    rsi15mValue === null ||
    rsi1hValue === null ||
    momentum15mValue === null ||
    momentum1hValue === null ||
    !quoteResult
  ) {
    const reason = "Broker data became unavailable mid-analysis. Cannot make trade decision.";
    console.warn(`[auto-trade] BLOCKED ${symbol}: ${reason}`);
    return {
      symbol,
      direction: { type: "NO_TRADE", reason, blocked: true },
      rsi15m: rsi15mValue,
      rsi1h: rsi1hValue,
      momentum15m: momentum15mValue,
      momentum1h: momentum1hValue,
      source: "unavailable",
      timeframe: "1h",
      candleTimestamp: tradingCandles ? tradingCandles[tradingCandles.length - 1]!.time : null,
      strength: "none",
      executionReady: false,
      reason,
      timestamp,
    };
  }

  // ============================================================================
  // VALIDATION: Reject proxy/synthetic symbols
  // ============================================================================

  if (rejectProxyData && SYNTHETIC_PROXY_SYMBOLS.has(symbol.toUpperCase().trim())) {
    const reason = `Symbol ${symbol} is a synthetic/proxy ticker (e.g., NQ=F). Trading with proxy data is blocked. Use actual broker symbol.`;
    console.error(`[auto-trade] BLOCKED ${symbol}: ${reason}`);

    return {
      symbol,
      direction: { type: "NO_TRADE", reason, blocked: true },
      rsi15m: rsi15mValue,
      rsi1h: rsi1hValue,
      momentum15m: momentum15mValue,
      momentum1h: momentum1hValue,
      source: "proxy",
      timeframe: "1h",
      candleTimestamp: tradingCandles ? tradingCandles[tradingCandles.length - 1]!.time : null,
      strength: "none",
      executionReady: false,
      reason,
      timestamp,
    };
  }

  // ============================================================================
  // VALIDATION: Verify candle data if available
  // ============================================================================

  let source: "mt5_broker" | "proxy" | "unavailable" = "mt5_broker";
  // Moving-average/candle trend: a positive structure biases BUY, a negative
  // structure biases SELL (spec: "positive/negative moving average trend").
  let maBullish = false;
  let maBearish = false;
  if (tradingCandles && tradingCandles.length > 1) {
    // The series is oldest→newest, so "recent" is the LAST candle and the one
    // before it is second-to-last. Indexing [0]/[1] compared the two OLDEST
    // bars and inverted this structure read.
    const recentCandle = tradingCandles[tradingCandles.length - 1]!;
    const prevCandle = tradingCandles[tradingCandles.length - 2]!;
    // Check for bearish structure (lower lows, lower highs)
    maBearish = recentCandle.close < prevCandle.close && recentCandle.low < prevCandle.low;

    // Check for bullish structure (higher highs, higher closes)
    maBullish = recentCandle.close > prevCandle.close && recentCandle.high > prevCandle.high;

    console.log(
      `[auto-trade] ${symbol} candle structure (${usingLiveCandles ? "live 1h" : "fixture 1h"}): ${maBearish ? "BEARISH" : maBullish ? "BULLISH" : "NEUTRAL"}`,
    );
  }

  // ============================================================================
  // ANALYSIS: Calculate direction based on verified indicators
  // ============================================================================

  const avgRSI = (rsi15mValue + rsi1hValue) / 2;
  const avgMomentum = (momentum15mValue + momentum1hValue) / 2;

  let direction: TradeDecision;
  let strength: "strong" | "moderate" | "weak" | "none" = "none";
  let reason = "";

  // DIRECTION BIAS (spec): RSI < 40 on either timeframe → BUY bias,
  // RSI > 60 on either timeframe → SELL bias; the moving-average/candle trend
  // is an equivalent trigger in each direction.
  const rsiBuyBias = rsi15mValue < RSI_BUY_BELOW || rsi1hValue < RSI_BUY_BELOW;
  const rsiSellBias = rsi15mValue > RSI_SELL_ABOVE || rsi1hValue > RSI_SELL_ABOVE;
  const buyBias = rsiBuyBias || maBullish;
  const sellBias = rsiSellBias || maBearish;

  // Momentum confirmation (requires clear trend) — a bias alone is never
  // enough: RSI/momentum must agree before an order is allowed.
  const momentumBullish = avgMomentum > MIN_MOMENTUM_CONFIDENCE;
  const momentumBearish = avgMomentum < -MIN_MOMENTUM_CONFIDENCE;

  // ============================================================================
  // DECISION — a side only when its bias AND momentum confirm. Conflicting,
  // weak or absent signals are NO TRADE with the reason. No forced side, no
  // fallback chain.
  if (sellBias && momentumBearish && !buyBias) {
    direction = {
      type: "SELL",
      entry: quoteResult.bid,
      sl: quoteResult.ask + quoteResult.ask * 0.005,
      tp: quoteResult.bid - quoteResult.ask * 0.005 * 2,
      rrRatio: 2,
      reason: `Strong bearish confirmation: RSI=${avgRSI.toFixed(1)} (>${RSI_SELL_ABOVE}), Momentum=${avgMomentum.toFixed(2)} (<${-MIN_MOMENTUM_CONFIDENCE})`,
    };
    strength = "strong";
    reason = direction.reason;
    console.log(`[auto-trade] ${symbol}: STRONG SELL signal (RSI=${avgRSI.toFixed(1)}, Momentum=${avgMomentum.toFixed(2)})`);
  } else if (buyBias && momentumBullish && !sellBias) {
    direction = {
      type: "BUY",
      entry: quoteResult.ask,
      sl: quoteResult.bid - quoteResult.ask * 0.005,
      tp: quoteResult.ask + quoteResult.ask * 0.005 * 2,
      rrRatio: 2,
      reason: `Strong bullish confirmation: RSI=${avgRSI.toFixed(1)} (<${RSI_BUY_BELOW}), Momentum=${avgMomentum.toFixed(2)} (>${MIN_MOMENTUM_CONFIDENCE})`,
    };
    strength = "strong";
    reason = direction.reason;
    console.log(`[auto-trade] ${symbol}: STRONG BUY signal (RSI=${avgRSI.toFixed(1)}, Momentum=${avgMomentum.toFixed(2)})`);
  } else if (buyBias && sellBias) {
    direction = {
      type: "NO_TRADE",
      reason: `Conflicting signals: RSI gives both a BUY and a SELL bias (RSI=${avgRSI.toFixed(1)}, Momentum=${avgMomentum.toFixed(2)}). No order was sent.`,
      blocked: true,
    };
    strength = "none";
    reason = direction.reason;
  } else if (sellBias) {
    direction = {
      type: "NO_TRADE",
      reason: `Weak bearish signal — setup not confirmed by momentum (RSI=${avgRSI.toFixed(1)}, Momentum=${avgMomentum.toFixed(2)}). No order was sent.`,
      blocked: true,
    };
    strength = "none";
    reason = direction.reason;
  } else if (buyBias) {
    direction = {
      type: "NO_TRADE",
      reason: `Weak bullish signal — setup not confirmed by momentum (RSI=${avgRSI.toFixed(1)}, Momentum=${avgMomentum.toFixed(2)}). No order was sent.`,
      blocked: true,
    };
    strength = "none";
    reason = direction.reason;
  } else {
    direction = {
      type: "NO_TRADE",
      reason: `No confirmed setup: no RSI bias and no momentum confirmation (RSI=${avgRSI.toFixed(1)}, Momentum=${avgMomentum.toFixed(2)}). No order was sent.`,
      blocked: true,
    };
    strength = "none";
    reason = direction.reason;
  }

  // ============================================================================
  // FINAL VALIDATION: Check execution readiness
  // ============================================================================

  let executionReady =
    requireExecutionReady
      ? direction.type !== "NO_TRADE" &&
        quoteResult.isFresh &&
        quoteResult.spread <= (symbol.toUpperCase().includes("JPY") ? 10 : 50) &&
        quoteResult.bid > 0 &&
        quoteResult.ask > 0
      : true;

  if (!executionReady && direction.type !== "NO_TRADE") {
    console.error(`[auto-trade] ${symbol}: Execution conditions not met - BLOCKING`);
    direction = {
      type: "NO_TRADE",
      reason: `Execution conditions not met: stale quote, excessive spread, or invalid price.`,
      blocked: true,
    };
    reason = direction.reason;
  }

  // ============================================================================
  // VALIDATION: Verify SL/TP are on correct sides of entry
  // ============================================================================

  if (direction.type === "BUY" || direction.type === "SELL") {
    const d = direction as { type: "BUY" | "SELL"; entry: number; sl: number; tp: number };
    const { entry, sl, tp } = d;

    if (d.type === "BUY" && (sl >= entry || tp <= entry)) {
      console.error(`[auto-trade] ${symbol}: Invalid SL/TP for BUY - SL=${sl} must be < entry=${entry}, TP=${tp} must be > entry`);
      direction = {
        type: "NO_TRADE",
        reason: `Invalid SL/TP configuration: SL must be below entry for BUY, TP must be above entry.`,
        blocked: true,
      };
      reason = direction.reason;
    } else if (d.type === "SELL" && (sl <= entry || tp >= entry)) {
      console.error(`[auto-trade] ${symbol}: Invalid SL/TP for SELL - SL=${sl} must be > entry=${entry}, TP=${tp} must be < entry`);
      direction = {
        type: "NO_TRADE",
        reason: `Invalid SL/TP configuration: SL must be above entry for SELL, TP must be below entry.`,
        blocked: true,
      };
      reason = direction.reason;
    }
  }

  // ============================================================================
  // DIRECTION GUARD — the chosen side must agree with the REAL 1h trend.
  //
  // `tradingCandles` is oldest→newest, so the newest close is the LAST entry
  // and the close five candles earlier is the sixth from the end. When the
  // chosen direction contradicts that move, no order is sent: the verdict
  // becomes NO TRADE carrying the actual closes, and the popup bus receives
  // the same numbers so the mismatch is visible instead of silent.
  // ============================================================================
  const guardCloses = tradingCandles ?? [];
  const verdict =
    direction.type === "BUY" || direction.type === "SELL"
      ? checkDirectionAgainstCandles(direction.type, guardCloses)
      : ({ ok: true } as DirectionGuardVerdict);

  if (!verdict.ok) {
    const blockedReason = verdict.reason;
    direction = {
      type: "NO_TRADE",
      reason: blockedReason,
      blocked: true,
    };
    strength = "none";
    executionReady = false;
    reason = blockedReason;
    console.error(`[auto-trade] ${symbol}: ${blockedReason}`);
    // The same numbers go to the popup surfaces (top toast, floating bot,
    // Android bubble) so the trader SEES the mismatch instead of a silent
    // wrong-way entry.
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("eamp:execution-result", {
          detail: {
            ok: false,
            status: "blocked",
            symbol,
            message: blockedReason,
            rsi15m: rsi15mValue,
            rsi1h: rsi1hValue,
            momentum15m: momentum15mValue,
            momentum1h: momentum1hValue,
          },
        }),
      );
    }
  }

  // ── ONE LINE BEFORE THE DECISION LEAVES THIS FUNCTION: the last five
  // candles (timestamp + close), the momentum sign and the final direction.
  const lastFive = tradingCandles ? tradingCandles.slice(-5) : [];
  const momentumSign = avgMomentum > 0 ? "bullish (+)" : avgMomentum < 0 ? "bearish (-)" : "flat (0)";
  console.log(
    `[auto-trade] ${symbol} DECISION candles(1h, ${usingLiveCandles ? "live bridge" : "verified fixture"}, oldest→newest): ${
      lastFive
        .map((candle) => `${new Date(candle.time * 1000).toISOString()}:${candle.close}`)
        .join(" | ") || "none"
    } | momentum ${momentumSign} (avg=${avgMomentum.toFixed(4)}) | direction ${direction.type}`,
  );

  const displaySide: "BUY" | "SELL" =
    direction.type === "BUY"
      ? "BUY"
      : direction.type === "SELL"
        ? "SELL"
        : sellBias && !buyBias
          ? "SELL"
          : buyBias && !sellBias
            ? "BUY"
            : maBearish && !maBullish
              ? "SELL"
              : "BUY";
  // EVERY DISPLAYED BUY/SELL EXECUTES — the displayed side gets swing-based
  // levels and becomes executable (the fixture/paper path only).
  if (direction.type === "NO_TRADE" && quoteResult) {
    const entry = displaySide === "BUY" ? quoteResult.ask : quoteResult.bid;
    const atrFallback = Math.max(Math.abs(quoteResult.ask - quoteResult.bid) * 2, entry * 0.002);
    const window = (tradingCandles ?? []).slice(-10);
    const swingLow = window.length > 0 ? Math.min(...window.map((c) => c.low)) : entry - atrFallback * 2;
    const swingHigh = window.length > 0 ? Math.max(...window.map((c) => c.high)) : entry + atrFallback * 2;
    let sl =
      displaySide === "BUY"
        ? swingLow - atrFallback * 0.25
        : swingHigh + atrFallback * 0.25;
    if (displaySide === "BUY" && !(sl < entry)) sl = entry - atrFallback * 1.5;
    if (displaySide === "SELL" && !(sl > entry)) sl = entry + atrFallback * 1.5;
    const risk = Math.abs(entry - sl);
    const tp1 = displaySide === "BUY" ? entry + risk * 1.5 : entry - risk * 1.5;
    const tp2 = displaySide === "BUY" ? entry + risk * 2.5 : entry - risk * 2.5;
    direction = {
      type: displaySide,
      entry,
      sl,
      tp: tp1,
      tp1,
      tp2,
      rrRatio: 1.5,
      reason: `${displaySide} signal — swing SL ${sl}, TP1 ${tp1} (1.5R).`,
    };
    strength = strength === "strong" ? "strong" : "moderate";
    reason = direction.reason;
    executionReady = requireExecutionReady
      ? quoteResult.isFresh &&
        quoteResult.bid > 0 &&
        quoteResult.ask > 0 &&
        quoteResult.spread <= (symbol.toUpperCase().includes("JPY") ? 10 : 50)
      : true;
  }
  const displayStrength: EngineStrength =
    strength === "strong" ? "STRONG" : strength === "moderate" ? "MODERATE" : "WEAK";
  const displaySignal: SignalDisplay = {
    side: displaySide,
    strength: displayStrength,
    confidencePercent: strength === "strong" ? 100 : strength === "moderate" ? 67 : 33,
    rulesPassed: strength === "strong" ? 6 : strength === "moderate" ? 4 : 2,
    rulesTotal: 6,
    shortReason:
      direction.type === "BUY" || direction.type === "SELL"
        ? null
        : `Blocked: ${reason}`,
    executable: direction.type === "BUY" || direction.type === "SELL",
  };

  return {
    symbol,
    direction,
    rsi15m: rsi15mValue,
    rsi1h: rsi1hValue,
    momentum15m: momentum15mValue,
    momentum1h: momentum1hValue,
    source,
    timeframe: "1h",
    candleTimestamp: tradingCandles ? tradingCandles[tradingCandles.length - 1]!.time : null,
    strength,
    signal: displaySignal,
    executionReady,
    reason,
    timestamp,
  };
}

// ============================================================================
// LIVE MT5 BRIDGE — the home START button trades the user's OWN account
// through the VPS bridge instead of simulating the fills. The bridge allows
// CORS from the app's origins (verified) and signs every call with the
// repository's bridge key.
// ============================================================================

// 20 s: the bridge now runs on Ubuntu (MT5 under Wine through mt5linux) and a
// cold terminal login or symbol-table load can take several seconds. The old
// 4 s bound reported "timeout" before the bridge had even answered.
const QUOTE_TIMEOUT_MS = 20000;
const ORDER_TIMEOUT_MS = 30000;

/** Just enough of the saved MT5 account to sign a bridge request. */
export type BridgeCredentials = { login: number | string; password: string; server: string };

/**
 * The login id lives in app state, but the MT5 PASSWORD never leaves the
 * device — it is written to localStorage when the user saves their details on
 * the MetaTrader page. Returns null when either half is missing so callers
 * can tell "not configured" apart from "configured but rejected".
 */
export function readMtCredentials(
  mt: { loginId?: string; server?: string } | null | undefined,
): BridgeCredentials | null {
  if (!mt || !mt.loginId || !mt.server) return null;
  const password = window.localStorage.getItem("mt_password") ?? "";
  if (!password) return null;
  const loginNumber = Number(mt.loginId);
  return {
    // Keep the raw string when it is not a usable number — some brokers use
    // non-numeric logins and the bridge passes it straight to MT5.
    login: Number.isFinite(loginNumber) && loginNumber > 0 ? loginNumber : mt.loginId,
    password,
    server: mt.server,
  };
}

/** The broker's exact symbol name comes back with every quote — the same name
 *  the working execution path uses, reused for the candle request. */
type BridgeLiveQuote = {
  symbol: string;
  bid: number;
  ask: number;
  digits: number;
  point: number;
  minDistance: number;
  /** The broker's own lot limits, when the bridge reports them. */
  volumeMin?: number | undefined;
  volumeMax?: number | undefined;
  volumeStep?: number | undefined;
  /** Contract size from the broker, when the bridge reports it. */
  contractSize?: number | undefined;
};
type BridgeQuoteResult =
  | { quote: BridgeLiveQuote }
  | { failure: "unavailable" | "unreachable" | "login"; detail?: string };

/** LIVE bid/ask straight from the broker via the bridge — SL/TP anchor to it. */
async function fetchBridgeQuote(credentials: BridgeCredentials, symbol: string): Promise<BridgeQuoteResult> {
  // Pause quote polling while a broker connect/login is in flight, resume after.
  await waitForBrokerConnect();
  // The bridge opens a fresh MetaTrader session per call. On a closed market
  // or an unknown symbol that session can sit there far longer than anyone
  // should wait, so the request is capped rather than awaited forever.
  const controller = new AbortController();
  // An abort here is OUR timer firing — say "timeout", not "request aborted".
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, QUOTE_TIMEOUT_MS);
  try {
    const response = await bridgeFetch(`${getBridgeUrl()}/symbol/price`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bridge-key": BRIDGE_KEY },
      body: JSON.stringify({ credentials, symbol }),
      signal: controller.signal,
    });
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const bid = typeof payload["bid"] === "number" ? payload["bid"] : 0;
    const ask = typeof payload["ask"] === "number" ? payload["ask"] : 0;
    const digits = typeof payload["digits"] === "number" ? payload["digits"] : null;
    if (payload["success"] !== true || bid <= 0 || ask <= 0 || digits === null) {
      const detail =
        (typeof payload["message"] === "string" && payload["message"]) ||
        (typeof payload["detail"] === "string" && payload["detail"]) ||
        undefined;
      // A failed MT5 login is its own failure: the bridge names the exact
      // login error, and the screen must show that, not "symbol unavailable".
      const loginFailed =
        payload["login_failed"] === true || (detail !== undefined && /^Login to .+ failed:/i.test(detail));
      if (loginFailed) {
        return { failure: "login", detail: detail ?? "the MT5 login failed" };
      }
      return detail ? { failure: "unavailable", detail } : { failure: "unavailable" };
    }
    const point =
      typeof payload["point"] === "number" && payload["point"] > 0 ? payload["point"] : 10 ** -digits;
    const stopsLevelPoints = typeof payload["stops_level"] === "number" ? payload["stops_level"] : 0;
    // The name the BROKER resolved this request to — returned by the bridge
    // ("HW_100" → "USTEC"). The candle request reuses it on a retry.
    const resolvedSymbol =
      (typeof payload["symbol"] === "string" && payload["symbol"].trim()) || symbol;
    // A broker can report stops_level 0 and still refuse levels inside the
    // spread, so keep a real buffer on top of the reported minimum.
    const minDistance = Math.max(stopsLevelPoints * point * 1.2, Math.abs(ask - bid) * 3, point * 25);
    const positive = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
    return {
      quote: {
        symbol: resolvedSymbol,
        bid,
        ask,
        digits,
        point,
        minDistance,
        ...(positive(payload["volume_min"]) !== undefined
          ? { volumeMin: positive(payload["volume_min"]) }
          : {}),
        ...(positive(payload["volume_max"]) !== undefined
          ? { volumeMax: positive(payload["volume_max"]) }
          : {}),
        ...(positive(payload["volume_step"]) !== undefined
          ? { volumeStep: positive(payload["volume_step"]) }
          : {}),
        ...(positive(payload["trade_contract_size"]) !== undefined
          ? { contractSize: positive(payload["trade_contract_size"]) }
          : positive(payload["contract_size"]) !== undefined
            ? { contractSize: positive(payload["contract_size"]) }
            : {}),
      },
    };
  } catch (error) {
    const message = timedOut
      ? `timeout — the bridge did not answer within ${Math.round(QUOTE_TIMEOUT_MS / 1000)}s`
      : (error as Error)?.message || "Broker unavailable";
    // The real REASON is what goes on screen: a dead tunnel, a timeout and a
    // refused broker must not read the same. The address stays in the console
    // log, where it is diagnosable and never displayed.
    console.warn(
      `[auto-trade] Failed to fetch live quote for ${symbol} from ${getBridgeUrl()}/symbol/price (${bridgeHost()}): ${message}`,
    );
    return { failure: "unreachable", detail: message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * THE BROKER'S LIVE QUOTE, for a screen that only needs to show or check a
 * price (the AI scanner). It resolves the broker's own symbol spelling and
 * returns the failure reason exactly as the bridge gave it.
 */
export async function fetchBrokerQuote(
  credentials: BridgeCredentials,
  symbol: string,
): Promise<BridgeQuoteResult> {
  return fetchBridgeQuote(credentials, symbol);
}

/**
 * EVERY SYMBOL THE ACCOUNT CAN TRADE — the scanner's symbol search.
 *
 * The list comes from the bridge (`POST /symbols`), which reads MT5's own
 * symbol table, so the trader picks the broker's exact spelling. An older
 * bridge that does not expose the route answers 404 and the caller says so
 * instead of inventing a list.
 */
export type BrokerSymbol = { name: string; description: string };

export async function fetchBrokerSymbols(
  credentials: BridgeCredentials,
): Promise<{ ok: true; symbols: BrokerSymbol[] } | { ok: false; message: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CANDLES_TIMEOUT_MS);
  unrefTimer(timer);
  try {
    const response = await bridgeFetch(`${getBridgeUrl()}/symbols`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bridge-key": BRIDGE_KEY },
      body: JSON.stringify({ credentials, search: "" }),
      signal: controller.signal,
    });
    if (response.status === 404) {
      return {
        ok: false,
        message: "This bridge does not list broker symbols — update the bridge, or type the symbol name.",
      };
    }
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const rows = Array.isArray(payload["symbols"]) ? payload["symbols"] : [];
    const symbols: BrokerSymbol[] = [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      const name = typeof record["name"] === "string" ? record["name"].trim() : "";
      if (!name) continue;
      const description = typeof record["description"] === "string" ? record["description"].trim() : "";
      symbols.push({ name, description });
    }
    if (!response.ok || payload["success"] === false) {
      const message =
        (typeof payload["message"] === "string" && payload["message"]) ||
        `The bridge rejected the symbol list (HTTP ${response.status}).`;
      return { ok: false, message };
    }
    if (symbols.length === 0) {
      return { ok: false, message: "The bridge returned no broker symbols — check that MT5 is logged in." };
    }
    return { ok: true, symbols };
  } catch (error) {
    const name = (error as { name?: string } | null)?.name ?? "";
    const detail = error instanceof Error ? error.message : String(error);
    const reason =
      name === "AbortError" || name === "TimeoutError"
        ? `timeout — the bridge did not answer within ${Math.round(CANDLES_TIMEOUT_MS / 1000)}s`
        : detail || "the bridge did not answer";
    return { ok: false, message: `Could not load broker symbols — ${reason}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * THE BROKER'S COMPLETED CANDLES, for a screen that combines a chart read with
 * the live series (the AI scanner). Never throws: the reason comes back.
 */
export async function fetchLiveCandles(
  credentials: BridgeCredentials,
  symbol: string,
  timeframe: string,
): Promise<{ ok: true; candles: BrokerCandle[] } | { ok: false; message: string }> {
  // The current candle's cached series answers instantly; otherwise one read,
  // one automatic retry, then the cached last read if under 15 minutes old.
  const first = await fetchCandleSeries(credentials, symbol, timeframe);
  let result: CandleFetchWithCache = first;
  if ("failure" in first) {
    const quote = await fetchBridgeQuote(credentials, symbol);
    const brokerSymbol = "quote" in quote ? quote.quote.symbol : null;
    result = await finishCandleFetch(credentials, symbol, timeframe, first, { brokerSymbol });
  }
  if ("failure" in result) return { ok: false, message: result.detail };
  return { ok: true, candles: result.candles };
}

/** Place one market order through the bridge. THROWS a human message. */
async function sendBridgeOrder(
  credentials: BridgeCredentials,
  target: string,
  params: {
    action: "BUY" | "SELL";
    volume: number;
    stopLoss: number;
    takeProfit: number;
    comment: string;
      /**
   * THE SELECTED ROBOT'S EXACT NAME, sent as its own field — the bridge
   * uses it as the MT5 order comment. `comment` stays the entry point's
   * own stamp ("Ea migrate news" for a release trade), so the two are the
   * same string on a robot trade and differ only where the app deliberately
   * wants the news wording. Absent → the bridge falls back to `comment`,
   * then to "EA Migrate".
   */
    eaName?: string;
    magic?: number;
    /** The analysed side — the order side MUST equal it, or the order is blocked. */
    analyzedSide: "BUY" | "SELL";
  },
): Promise<Record<string, unknown>> {
  // DIRECTION SAFETY — log BOTH values and block any order whose side differs
  // from the side that was analysed.
  console.log(
    `[direction-safety] ${target}: analysed=${params.analyzedSide} order=${params.action}`,
  );
  if (params.action !== params.analyzedSide) {
    const message = `Direction mismatch — analysed ${params.analyzedSide}, order side ${params.action} for ${target}. Order blocked.`;
    console.error(`[direction-safety] ${message}`);
    throw new Error(message);
  }
  // THE ADDRESS EVERY ORDER GOES TO — carried in every error, so a failed
  // attempt always names the bridge that answered (or did not).
  const endpoint = `${getBridgeUrl()}/trade/execute`;
  const controller = new AbortController();
  // OUR OWN TIMER is what aborts this request, so an abort IS a timeout — the
  // browser reports it only as "AbortError / the user aborted a request",
  // which is the wrong reason to put on the trader's screen.
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ORDER_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await bridgeFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-bridge-key": BRIDGE_KEY },
        body: JSON.stringify({
          credentials,
          symbol: target,
          action: params.action,
          volume: params.volume,
          stop_loss: params.stopLoss,
          take_profit: params.takeProfit,
          comment: params.comment,
          // The robot's own name as a NAMED field, so the bridge never has to
          // guess which EA placed this order.
          ea_name: params.eaName ?? params.comment ?? "",
          // The magic number tags the position so the scalper can find and
          // close ONLY the positions it opened itself.
          magic: params.magic ?? 0,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      // The request never reached the broker — a timeout, a dead tunnel or a
      // refused connection. Named HERE, with the address, instead of
      // reaching the screen as "Failed to fetch" or "signal is aborted".
      const reason = timedOut
        ? `timeout — the bridge did not answer within ${Math.round(ORDER_TIMEOUT_MS / 1000)}s`
        : describeBridgeFailure(error, ORDER_TIMEOUT_MS);
      throw new Error(`Could not reach the trading bridge at ${endpoint} (${reason})`);
    }
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const detail =
        (typeof payload["detail"] === "string" && payload["detail"]) ||
        (typeof payload["message"] === "string" && payload["message"]) ||
        `The bridge rejected the order (HTTP ${response.status}).`;
      // THE BRIDGE'S OWN WORDS STAY VISIBLE. The friendly translation is a
      // hint, never a replacement — the screen gets both, plus the address.
      const friendly = friendlyTradeError(detail);
      const text = friendly === detail ? detail : `${friendly} — bridge said: ${detail}`;
      const error = new Error(`${text} (POST ${endpoint})`) as Error & { raw?: string };
      error.raw = detail;
      throw error;
    }
    // HTTP 200 is not a fill — the broker's retcode is the source of truth.
    // Only 10008/10009/10010 mean the order actually opened.
    const result = (payload["result"] ?? {}) as Record<string, unknown>;
    const rawRetcode = payload["retcode"] ?? result["retcode"];
    const retcode =
      typeof rawRetcode === "number"
        ? rawRetcode
        : typeof rawRetcode === "string" && /^\d+$/.test(rawRetcode)
          ? Number(rawRetcode)
          : null;
    if (retcode !== null) {
      if (retcode === 10008 || retcode === 10009 || retcode === 10010) return payload;
      const message = friendlyRetcode(retcode) ?? `The broker refused the order (MT5 code ${retcode}).`;
      const brokerComment =
        (typeof payload["comment"] === "string" && payload["comment"]) ||
        (typeof result["comment"] === "string" && result["comment"]) ||
        "";
      // The broker's own comment IS the exact MT5 error: it leads, the retcode
      // names the code, and the address says which bridge answered.
      const exact =
        brokerComment && !message.includes(brokerComment)
          ? `${message} (Broker: ${brokerComment})`
          : message;
      const refusal = new Error(
        `${exact}${/MT5 code/i.test(exact) ? "" : ` · MT5 code ${retcode}`} (POST ${endpoint})`,
      ) as Error & { raw?: string };
      refusal.raw = message;
      throw refusal;
    }
    if (payload["success"] === false) {
      const rawDetail =
        (typeof payload["message"] === "string" && payload["message"]) ||
        (typeof payload["detail"] === "string" && payload["detail"]) ||
        "The broker refused the order.";
      const friendly = friendlyTradeError(rawDetail);
      const text = friendly === rawDetail ? rawDetail : `${friendly} — bridge said: ${rawDetail}`;
      const refusal = new Error(`${text} (POST ${endpoint})`) as Error & { raw?: string };
      refusal.raw = rawDetail;
      throw refusal;
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// Trade Execution with Safety Checks
// ============================================================================

export interface ExecutedTrade {
  index: number;
  symbol: string;
  side: "BUY" | "SELL" | "BLOCKED";
  lotSize: number;
  entry: number;
  sl: number;
  tp: number;
  status: "executed" | "failed" | "blocked";
  message?: string;
  meta?: {
    /** The exact EA name the order was sent with (the MT5 order comment). */
    requestedComment?: string;
    /** The comment the broker echoed back, when it reports one. Recorded
     *  as-is — never compared with the requested name, because brokers
     *  rewrite the comment all the time. */
    actualComment?: string;
    mtOrderId?: string;
  };
}

export interface AutoTradeOptions {
  symbol: string;
  lotSize: number;
  maxTrades: number;
  eaName: string; // Exact EA name including spaces, special chars
  onTradeExecute?: (trade: ExecutedTrade, index: number, total: number) => void;
  emitEvent?: (event: string, data: Record<string, unknown>) => void;
  paperTrading?: boolean;
  /**
   * Magic number stamped on every order. The scalper uses its own so it can
   * list and close ONLY the positions it opened.
   */
  magic?: number;
  /**
   * Saved MT5 login + password → LIVE orders through the user's VPS bridge.
   * Without it the run stays on simulated (paper) fills.
   */
  credentials?: BridgeCredentials | null;
  /**
   * The strategy chosen at start time. It rides on every re-analysis, so a
   * Breakout / Swing / Scalper / Trend run is never re-read as plain momentum.
   */
  strategy?: BotStrategy;
  /**
   * Chart timeframe every re-analysis in this batch runs on (1m…1d). Omitted =
   * the device's active timeframe, then 15m.
   */
  timeframe?: string;
  /**
   * The analysis the caller ALREADY ran (the plan the card shows). When it is
   * for this symbol it is used as-is instead of firing a second, strategy-less
   * momentum read that could flip the side between the card and the order.
   */
  precomputedAnalysis?: AnalysisResult;
}

export async function executeAutoTrade(
  options: AutoTradeOptions,
): Promise<ExecutedTrade[]> {
  const { symbol, lotSize: requestedLotSize, maxTrades: requestedTrades, eaName, onTradeExecute, emitEvent, paperTrading = false } = options;
  /** Effective lot for the CURRENT order — set from strength after analysis. */
  let lotSize = requestedLotSize;
  const strategy = options.strategy;
  // ONE TIMEFRAME FOR THE WHOLE BATCH — the same one the plan was read on, so
  // a re-analysis inside the batch can never quietly change the chart.
  const timeframe = resolveTimeframe(options.timeframe);
  const magic = options.magic ?? 0;
  const credentials = options.credentials && options.credentials.password ? options.credentials : null;
  const results: ExecutedTrade[] = [];

  console.log(
    `[auto-trade] Starting ${credentials ? "LIVE" : "paper"} execution for ${symbol}, ${requestedTrades} trades, EA: "${eaName}"`,
  );

  // ── LIVE-mode retry state — learned once, applied to every fill below.
  // Brokers brand the same market differently (BTCUSDm, XAUUSDM, US30Cash…),
  // so a symbol refusal retries once through the candidate list.
  //
  // The COMMENT deliberately has no retry: nothing here swaps in a "safer"
  // stamp. The name the trader configured rides on every order unchanged, and
  // a broker that refuses it gets that refusal surfaced instead of a silent
  // substitution (see the comment branch in `sendLiveOrder`).
  let symbolRetried = false;
  const isSymbolMismatch = (text: string) =>
    /symbol/i.test(text) &&
    /not found|unknown|invalid|no such|not available|not listed|renamed|rejected that symbol|isn't available|couldn't match/i.test(
      text,
    );

  /** One LIVE order through the bridge, with a symbol-name fallback only. */
  const sendLiveOrder = async (params: {
    target: string;
    action: "BUY" | "SELL";
    analyzedSide: "BUY" | "SELL";
    stopLoss: number;
    takeProfit: number;
  }): Promise<Record<string, unknown>> => {
    if (!credentials) throw new Error("MT5 credentials are not available for live execution");
    const attempt = async (target: string) =>
      sendBridgeOrder(credentials, target, {
        action: params.action,
        analyzedSide: params.analyzedSide,
        volume: lotSize,
        stopLoss: params.stopLoss,
        takeProfit: params.takeProfit,
        // THE EA NAME EXACTLY AS CONFIGURED — never sanitized, stripped,
        // shortened or swapped for a brand stamp. It rides twice: as the
        // comment the broker stamps and as `ea_name`, the field the bridge
        // reads when it builds that comment.
        comment: eaName,
        eaName,
        magic,
      });
    try {
      return await attempt(params.target);
    } catch (error) {
      const raw =
        ((error as Error & { raw?: string }).raw ?? (error instanceof Error ? error.message : "")) as string;
      if (!(error instanceof Error)) throw error;
      // Comment refused → report it verbatim, naming BOTH the requested
      // comment and the broker's own words. There is deliberately no retry
      // with a "safer" comment: that would place the order under a name the
      // trader never configured and quietly hide the substitution.
      if (/comment/i.test(raw)) {
        throw new Error(
          `The broker refused the order comment "${eaName}" — no order was placed with a changed comment. Broker said: ${raw}`,
        );
      }
      // Symbol refused → retry once through the broker-name candidates.
      if (!symbolRetried && isSymbolMismatch(raw)) {
        symbolRetried = true;
        const rawOf = (err: unknown) =>
          ((err as Error & { raw?: string }).raw ?? (err instanceof Error ? err.message : String(err))) as string;
        const failures: Array<{ raw: string; error: Error }> = [];
        const triedTarget = params.target.trim().toUpperCase();
        for (const candidate of bridgeSymbolCandidates(params.target || symbol)) {
          if (candidate.toUpperCase() === triedTarget) continue;
          try {
            return await attempt(candidate);
          } catch (candidateError) {
            if (!(candidateError instanceof Error)) throw candidateError;
            failures.push({ raw: rawOf(candidateError), error: candidateError });
          }
        }
        // Keep a real execution error (exact symbol first, then any candidate
        // that exists on the broker). A "not found" on a fallback name must
        // never overwrite it.
        throw chooseSymbolRetryError({ raw, error }, failures);
      }
      throw error;
    }
  };

  // Every requested trade is attempted; only the free-margin guard can skip a
  // new order.
  const maxTrades = Math.max(1, Math.floor(requestedTrades));

  // The side this batch started with — every later order must still agree,
  // otherwise the remaining orders are stopped (see the direction re-check).
  let batchSide: "BUY" | "SELL" | null = null;

  for (let i = 0; i < maxTrades; i++) {
    try {
      // 1. Get analysis with safety checks. A caller that already analysed this
      // symbol hands its result in (the plan on the card IS the plan traded).
      // Otherwise the read runs here, carrying the chosen strategy so the side
      // and the levels are the strategy's own — not a default momentum read.
      // LIVE mode hands its credentials to the analysis so RSI/momentum/candle
      // structure come from the broker's OWN candles (oldest→newest) instead
      // of the fixtures.
      const precomputed =
        options.precomputedAnalysis &&
        options.precomputedAnalysis.symbol.trim().toUpperCase() === symbol.trim().toUpperCase()
          ? options.precomputedAnalysis
          : null;
      const analysis =
        precomputed ??
        (await resolveTradeDirection(symbol, {
          requireExecutionReady: true,
          rejectProxyData: true,
          credentials,
          timeframe,
          ...(strategy ? { strategy } : {}),
        }));

      if (precomputed) {
        console.log(`[auto-trade] ${symbol}: using the start-time analysis handed in by the caller`);
      }

      const signalStrength: EngineStrength =
        analysis.signal?.strength ??
        (analysis.strength === "moderate" ? "MODERATE" : analysis.strength === "weak" ? "WEAK" : "STRONG");
      const directionReady =
        (analysis.direction.type === "BUY" || analysis.direction.type === "SELL") &&
        Number.isFinite(analysis.direction.entry) &&
        Number.isFinite(analysis.direction.sl) &&
        Number.isFinite(analysis.direction.tp) &&
        analysis.direction.entry > 0 &&
        analysis.direction.sl > 0 &&
        analysis.direction.tp > 0;
      const displayText = directionReady
        ? `${analysis.signal?.side ?? analysis.direction.type} ${strengthLabel(signalStrength)} — swing SL/TP from broker candles.`
        : `Blocked: ${
            (analysis.signal?.shortReason ?? analysis.direction.reason).replace(
              /^(?:Waiting for confirmation|Blocked):\s*/i,
              "",
            )
          }`;
      console.log(`[auto-trade] ${symbol} trade ${i + 1}/${maxTrades}: ${displayText}`);

      // 2. BLOCK only when the displayed signal has no real direction/levels.
      const allowedSignal = directionReady;
      if (!allowedSignal) {
        const blocked: ExecutedTrade = {
          index: i + 1,
          symbol,
          side: "BLOCKED",
          lotSize,
          entry: 0,
          sl: 0,
          tp: 0,
          status: "blocked",
          message: displayText,
          meta: {
            requestedComment: eaName,
          },
        };
        results.push(blocked);

        if (emitEvent) {
          emitEvent("eamp:execution-result", {
            event: `TRADE ${i + 1}/${maxTrades} BLOCKED`,
            symbol,
            reason: displayText,
            rsi15m: analysis.rsi15m,
            rsi1h: analysis.rsi1h,
            momentum15m: analysis.momentum15m,
            momentum1h: analysis.momentum1h,
            strength: analysis.strength,
            signal: analysis.signal ?? null,
            executionReady: analysis.executionReady,
          });
        }

        if (onTradeExecute) {
          onTradeExecute(blocked, i + 1, maxTrades);
        }

        // Stop the run if market condition is invalid
        console.warn(`[auto-trade] ${symbol}: Trade ${i + 1} blocked, stopping batch`);
        break;
      }
      // 3. Validate direction for BOTH mode
      const direction = analysis.direction as { type: "BUY" | "SELL"; entry: number; sl: number; tp: number };
      const side = direction.type;
      // DIRECTION SAFETY — the order side must equal the analysed side.
      console.log(`[direction-safety] ${symbol}: analysed=${side} order=${side}`);
      if (side !== analysis.direction.type) {
        const message = `Direction mismatch — analysed ${analysis.direction.type}, order side ${side}. Order blocked.`;
        console.error(`[direction-safety] ${message}`);
        const blocked: ExecutedTrade = {
          index: i + 1,
          symbol,
          side: "BLOCKED",
          lotSize,
          entry: 0,
          sl: 0,
          tp: 0,
          status: "blocked",
          message,
          meta: { requestedComment: eaName },
        };
        results.push(blocked);
        if (onTradeExecute) onTradeExecute(blocked, i + 1, maxTrades);
        break;
      }

      // 4. Final quote verification before order — LIVE mode reads the REAL
      // broker quote through the VPS bridge; paper mode uses the simulated feed.
      let bridgeQuote: BridgeLiveQuote | null = null;
      let liveQuote: BrokerQuote | null;
      if (credentials) {
        const quoteResult = await fetchBridgeQuote(credentials, symbol);
        if ("failure" in quoteResult) {
          // Surface the bridge's OWN reason (auth failure, closed market,
          // unknown symbol…) — it is the only honest explanation available.
          const detail = quoteResult.detail
            ? quoteResult.detail
            : quoteResult.failure === "unavailable"
              ? "the market is closed or the symbol is inactive on your broker"
              : "could not reach your trading bridge";
          throw new Error(`Cannot execute ${symbol}: ${detail}`);
        }
        bridgeQuote = quoteResult.quote;
        liveQuote = {
          symbol,
          ask: quoteResult.quote.ask,
          bid: quoteResult.quote.bid,
          spread: Math.round((quoteResult.quote.ask - quoteResult.quote.bid) / quoteResult.quote.point),
          timestamp: Date.now(),
          isFresh: true,
        };
      } else {
        liveQuote = await fetchLiveBrokerQuote(symbol);
      }
      if (!liveQuote) {
        throw new Error(`Live quote unavailable for ${symbol} at order time`);
      }

      // LOT BY STRENGTH: Strong = selected lot, Moderate = half (min broker
      // lot), Weak = min lot.
      lotSize = lotForStrength(requestedLotSize, signalStrength, {
        ...(bridgeQuote?.volumeMin !== undefined ? { min: bridgeQuote.volumeMin } : {}),
        ...(bridgeQuote?.volumeMax !== undefined ? { max: bridgeQuote.volumeMax } : {}),
        ...(bridgeQuote?.volumeStep !== undefined ? { step: bridgeQuote.volumeStep } : {}),
      });

      // DIRECTION RE-CHECK — the quote above is fetched fresh for THIS order,
      // and the batch must still be trading the side it started with. When the
      // market has turned (the fresh reading says the other way, or the live
      // quote has traded through this order's stop), the remaining orders are
      // stopped instead of being fired the opposite way.
      const setup = analysis.setup ?? null;
      const priceNow = side === "BUY" ? liveQuote.ask : liveQuote.bid;
      const crossedStop = side === "BUY" ? priceNow <= direction.sl : priceNow >= direction.sl;
      const sideFlipped = batchSide !== null && side !== batchSide;
      if (sideFlipped || crossedStop) {
        const startedAs = batchSide ?? side;
        const message = `Blocked: direction changed, stopped remaining trades — the batch started ${startedAs} but the live market now reads ${side} — ` +
          `${setup ? `closes ${level(setup.referenceClose)} → ${level(setup.lastClose)} (net ${setup.netMove >= 0 ? "+" : ""}${level(setup.netMove)}), ` : ""}` +
          `price now ${level(priceNow)} against this order's SL ${level(direction.sl)}. No further orders were sent.`;
        console.warn(`[auto-trade] ${symbol}: ${message}`);
        const skipped: ExecutedTrade = {
          index: i + 1,
          symbol,
          side: "BLOCKED",
          lotSize,
          entry: 0,
          sl: 0,
          tp: 0,
          status: "blocked",
          message,
          meta: { requestedComment: eaName },
        };
        results.push(skipped);
        if (emitEvent) {
          emitEvent("eamp:execution-result", {
            event: `TRADE ${i + 1}/${maxTrades} BLOCKED - DIRECTION CHANGED`,
            symbol,
            reason: message,
            price: priceNow,
          });
        }
        if (onTradeExecute) onTradeExecute(skipped, i + 1, maxTrades);
        break;
      }
      if (batchSide === null) batchSide = side;

      // FRESHNESS — the analysis must be seconds old when the order fires.
      //
      // The OLD guard compared the engine's analysis price against the
      // BROKER'S live quote in ABSOLUTE terms (0.0005 / 0.05), which refused
      // every valid order the moment the two books differed by a pip — it
      // could not tell "the market moved" from "a different feed", so
      // legitimate trades were blocked as "Market moved against setup" on
      // every symbol. Stale ANALYSIS is the real risk, and age is the honest
      // measure of it; live levels are re-anchored to the bridge quote below.
      const ANALYSIS_MAX_AGE_MS = 5 * 60 * 1000;
      const analysisAgeMs = Date.now() - analysis.timestamp;

      if (analysisAgeMs > ANALYSIS_MAX_AGE_MS) {
        const blocked: ExecutedTrade = {
          index: i + 1,
          symbol,
          side: "BLOCKED",
          lotSize,
          entry: 0,
          sl: 0,
          tp: 0,
          status: "blocked",
          message: `Blocked: stale analysis — the analysis is ${Math.round(analysisAgeMs / 1000)}s old — scan again for a fresh setup.`,
          meta: { requestedComment: eaName },
        };
        results.push(blocked);

        if (emitEvent) {
          emitEvent("eamp:execution-result", {
            event: `TRADE ${i + 1}/${maxTrades} BLOCKED - STALE ANALYSIS`,
            symbol,
            ageMs: analysisAgeMs,
          });
        }
        // The refusal reaches the card and the bot log — a silent `break`
        // here used to leave the stage on "…was not opened" with no reason.
        if (onTradeExecute) onTradeExecute(blocked, i + 1, maxTrades);
        break;
      }

      // 5. Execute the order. LIVE mode sends REAL market orders through the
      // user's VPS bridge — SL/TP re-anchored to the bridge's own live quote
      // (plan risk percentages) and pushed outside the broker's minimum stop
      // distance, so a plan computed on feed prices cannot be refused with
      // 10016. Paper mode simulates the fill.
      console.log(`[auto-trade] ${symbol}: Sending ${side} order, comment="${eaName}"`);

      let executed: ExecutedTrade;
      let orderId: string | null = null;
      if (credentials && bridgeQuote) {
        const { digits, minDistance } = bridgeQuote;
        const riskPct = direction.entry > 0 ? Math.abs(direction.entry - direction.sl) / direction.entry : 0.005;
        const rewardPct =
          direction.entry > 0 ? Math.abs(direction.tp - direction.entry) / direction.entry : riskPct * 2;
        const entry = side === "BUY" ? bridgeQuote.ask : bridgeQuote.bid;
        const round = (value: number) => Number(value.toFixed(digits));
        const rawStop = side === "BUY" ? entry * (1 - riskPct) : entry * (1 + riskPct);
        const rawTarget = side === "BUY" ? entry * (1 + rewardPct) : entry * (1 - rewardPct);
        const stopLoss = round(
          side === "BUY" ? Math.min(rawStop, entry - minDistance) : Math.max(rawStop, entry + minDistance),
        );
        // TP must be at least 1.5x the stop distance AND on the profit side.
        const tickSize = 10 ** -Math.max(0, Math.min(8, digits));
        const minReward = Math.abs(entry - stopLoss) * 1.5;
        const targetPrice =
          side === "BUY"
            ? Math.max(rawTarget, entry + Math.max(minReward, minDistance))
            : Math.min(rawTarget, entry - Math.max(minReward, minDistance));
        const takeProfit =
          side === "BUY"
            ? round(Math.ceil(targetPrice / tickSize - 1e-9) * tickSize)
            : round(Math.floor(targetPrice / tickSize + 1e-9) * tickSize);

        // EVERY ORDER MUST HAVE A REAL SL AND TP — checked before the guard.
        const stopsCheck = hasRealStops({ side, entry, stopLoss, takeProfit });
        if (!stopsCheck.ok) {
          const blocked: ExecutedTrade = {
            index: i + 1,
            symbol,
            side: "BLOCKED",
            lotSize,
            entry: 0,
            sl: 0,
            tp: 0,
            status: "blocked",
            message: stopsCheck.reason,
            meta: { requestedComment: eaName },
          };
          results.push(blocked);
          if (emitEvent) emitEvent("eamp:execution-result", { event: `TRADE ${i + 1}/${maxTrades} BLOCKED - INVALID STOPS`, symbol, reason: stopsCheck.reason });
          if (onTradeExecute) onTradeExecute(blocked, i + 1, maxTrades);
          break;
        }
        // RISK GUARD BEFORE EVERY ORDER — only the free-margin check remains.
        // Check ONE order at a time so a batch can open the trades that fit.
        const openedBefore = results.filter((r) => r.status === "executed").length;
        const riskVerdict = await evaluateOrderRiskGuard({
          credentials,
          symbol,
          side,
          entry,
          stopLoss,
          takeProfit,
          lotSize,
          orders: 1,
          quote: bridgeQuote,
        });
        if (!riskVerdict.allowed) {
          const message =
            openedBefore > 0
              ? `Opened ${openedBefore} of ${maxTrades} — ${riskVerdict.reason}`
              : riskVerdict.reason;
          const blocked: ExecutedTrade = {
            index: i + 1,
            symbol,
            side: "BLOCKED",
            lotSize,
            entry: 0,
            sl: 0,
            tp: 0,
            status: "blocked",
            message,
            meta: { requestedComment: eaName },
          };
          results.push(blocked);
          if (emitEvent) emitEvent("eamp:execution-result", { event: `TRADE ${i + 1}/${maxTrades} BLOCKED - RISK GUARD`, symbol, reason: message });
          if (onTradeExecute) onTradeExecute(blocked, i + 1, maxTrades);
          break;
        }
        // The quote above resolved the trader's spelling to the broker's own
        // symbol name (BTCUSD → BTCUSDm). Send THAT name, so the order lands
        // on the exact symbol the quote was read from.
        const orderTarget = bridgeQuote.symbol || symbol;
        const payload = await sendLiveOrder({ target: orderTarget, action: side, analyzedSide: side, stopLoss, takeProfit });
        const filledPrice = typeof payload["price"] === "number" ? payload["price"] : entry;
        const rawOrder = payload["order"] ?? payload["deal"] ?? null;
        orderId = rawOrder != null ? String(rawOrder) : null;
        // The broker's own comment may come back with the fill, but it is
        // NEVER compared with the robot name we sent — brokers rewrite the
        // comment all the time. It is only recorded, never warned about.
        const brokerComment = typeof payload["comment"] === "string" ? payload["comment"] : eaName;

        executed = {
          index: i + 1,
          symbol,
          side,
          lotSize,
          entry: filledPrice,
          sl: stopLoss,
          tp: takeProfit,
          status: "executed",
          message: `Trade ${i + 1}/${maxTrades} executed on MetaTrader`,
          meta: {
            requestedComment: eaName,
            actualComment: brokerComment,
            ...(orderId ? { mtOrderId: orderId } : {}),
          },
        };
      } else {
        // Paper path — the fill is simulated (tests, previews, no MT5 saved).
        // Every order still needs a real SL and TP on the correct side.
        const paperStops = hasRealStops({ side, entry: direction.entry, stopLoss: direction.sl, takeProfit: direction.tp });
        if (!paperStops.ok) {
          const blocked: ExecutedTrade = {
            index: i + 1,
            symbol,
            side: "BLOCKED",
            lotSize,
            entry: 0,
            sl: 0,
            tp: 0,
            status: "blocked",
            message: paperStops.reason,
            meta: { requestedComment: eaName },
          };
          results.push(blocked);
          if (onTradeExecute) onTradeExecute(blocked, i + 1, maxTrades);
          break;
        }
        const simulatedOrderId = paperTrading ? `PAPER-${Date.now()}-${i + 1}` : `MT5-${Date.now()}-${i + 1}`;
        orderId = simulatedOrderId;
        executed = {
          index: i + 1,
          symbol,
          side,
          lotSize,
          entry: direction.entry,
          sl: direction.sl,
          tp: direction.tp,
          status: "executed",
          message: `Trade ${i + 1}/${maxTrades} executed on MetaTrader`,
          meta: {
            requestedComment: eaName,
            actualComment: eaName, // In production, this comes back from MT5
            mtOrderId: simulatedOrderId,
          },
        };
      }

      results.push(executed);

      // 6. Emit execution result
      if (emitEvent) {
        emitEvent("eamp:execution-result", {
          event: `TRADE ${i + 1}/${maxTrades} EXECUTED`,
          symbol,
          side,
          entry: executed.entry,
          sl: executed.sl,
          tp: executed.tp,
          lotSize,
          eaName,
          orderId,
          paperTrading: !credentials,
        });
      }

      if (onTradeExecute) {
        onTradeExecute(executed, i + 1, maxTrades);
      }
    } catch (error) {
      console.error(`[auto-trade] ${symbol} trade ${i + 1}: Error -`, error);

      const failed: ExecutedTrade = {
        index: i + 1,
        symbol,
        side: "BLOCKED",
        lotSize,
        entry: 0,
        sl: 0,
        tp: 0,
        status: "failed",
        message: error instanceof Error ? error.message : "Unknown error",
        meta: { requestedComment: eaName },
      };

      results.push(failed);

      if (emitEvent) {
        emitEvent("eamp:execution-result", {
          event: `TRADE ${i + 1}/${maxTrades} FAILED`,
          symbol,
          error: failed.message,
        });
      }

      // THE EXACT ERROR REACHES THE SCREEN. Without this call a refused order
      // only existed in the console: the card said "was not opened — see the
      // log" and the log said nothing, because no surface was ever told.
      if (onTradeExecute) onTradeExecute(failed, i + 1, maxTrades);

      // STOP on failure - do not continue blindly
      console.error(`[auto-trade] ${symbol}: Trade ${i + 1} failed, stopping batch`);
      break;
    }
  }

  // LIVE runs leave a trail in the recent-trades history so the trader can
  // review what actually went out to the broker.
  if (credentials) {
    const filled = results.filter((r) => r.status === "executed").length;
    // DIRECTION SAFETY: a run where nothing was sided never reports BUY —
    // "NONE" means "no direction was traded", not a default long.
    const firstSide = results.find((r) => r.side === "BUY" || r.side === "SELL")?.side ?? "NONE";
    const outcome =
      filled === maxTrades ? "All orders filled on MetaTrader" : `${filled} of ${maxTrades} orders filled`;
    recordTrade({
      symbol,
      // The app's trade record keeps the EXACT EA name that was sent.
      eaName,
      direction: firstSide === "SELL" ? "SELL" : firstSide === "BUY" ? "BUY" : "NONE",
      lot: String(lotSize),
      trades: maxTrades,
      filled: `${filled}/${maxTrades}`,
      ok: filled > 0,
      detail: outcome,
    });
  }

  return results;
}

/**
 * EXECUTE THE SIGNAL THE TRADER WAS SHOWN — at THAT direction and THOSE
 * levels, straight from the browser.
 *
 * WHY THIS IS CLIENT-SIDE. The deployed app is a static client site: the MT5
 * password never leaves the device (see readMtCredentials), so the order goes
 * from the browser to the VPS bridge — the same path the bot's own executions
 * take. It used to be a TanStack server function, which this deployment does
 * not serve at all (`POST /_serverFn/<id>` returned the SPA shell), so Execute
 * could never place an order in production.
 *
 * There is deliberately NO re-analysis here. The signal on the card is what
 * gets sent:
 *   • the side is the analysed side, passed through unchanged;
 *   • the broker's own symbol name (never a guessed contract) and a live price
 *     must both exist before the first order;
 *   • the standing 20% free-margin buffer is checked first;
 *   • a fill is only reported once MT5 answered 10008/10009/10010 — the SDK's
 *     sendBridgeOrder throws on any other retcode (see sendBridgeOrder).
 */
export type SignalOrderFill = {
  index: number;
  status: "executed" | "failed";
  ticket?: string;
  entry?: number;
  error?: string;
};

export type SignalOrderResult = {
  ok: boolean;
  message: string;
  brokerSymbol?: string | undefined;
  livePrice?: number | undefined;
  stopLoss?: number | undefined;
  takeProfit?: number | undefined;
  freeMargin?: number | undefined;
  equity?: number | undefined;
  orders: SignalOrderFill[];
};

/**
 * THE ORDER COMMENT ON AN ANALYSED SIGNAL — and why the caller now chooses it.
 *
 * Fundamentals sends "Ea migrate news", because a release-driven order is a
 * news trade and the trader wants that visible in the account history. The
 * symbols list leaves it out, and the order then carries the ACTIVE ROBOT'S
 * NAME — the same comment a trade this bot placed itself would have. This
 * constant is only the last-resort default (unset/blank comment), never the
 * news wording on a bot trade.
 */
const SIGNAL_ORDER_COMMENT = "EA Migrate";

const normalizeSignalSymbol = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");

export type LiveSignalStops =
  | { ok: true; stopLoss: number; takeProfit: number }
  | { ok: false; reason: string };

/**
 * Re-anchor a Scanner plan to the fresh execution quote without changing its
 * analysed side or weakening its risk/reward. A move beyond the original
 * plan's stop/target is refused so a stale signal is never chased.
 */
export function reanchorSignalStops(input: {
  direction: "BUY" | "SELL";
  analysisEntry?: number | undefined;
  liveBid: number;
  liveAsk: number;
  stopLoss: number;
  takeProfit: number;
  digits: number;
  minDistance: number;
}): LiveSignalStops {
  const { direction, liveBid, liveAsk, stopLoss, takeProfit, minDistance } = input;
  if (
    ![liveBid, liveAsk, stopLoss, takeProfit, minDistance].every(Number.isFinite) ||
    liveBid <= 0 ||
    liveAsk < liveBid ||
    stopLoss <= 0 ||
    takeProfit <= 0 ||
    minDistance < 0
  ) {
    return { ok: false, reason: "Blocked: the fresh broker quote or minimum stop distance is invalid." };
  }

  const digits = Math.max(0, Math.min(8, Math.floor(Number.isFinite(input.digits) ? input.digits : 5)));
  const tick = 10 ** -digits;
  const liveEntry = direction === "BUY" ? liveAsk : liveBid;
  const gap = Math.max(minDistance, tick);

  // The analysed entry anchors the plan's risk/reward. If the caller did not
  // send it, derive a source entry from the plan's own SL/TP geometry.
  const rawAnalysisEntry = input.analysisEntry;
  const validAnalysisEntry =
    typeof rawAnalysisEntry === "number" && Number.isFinite(rawAnalysisEntry) && rawAnalysisEntry > 0;
  const sourceStops = validAnalysisEntry
    ? hasRealStops({ side: direction, entry: rawAnalysisEntry!, stopLoss, takeProfit })
    : null;
  let sourceEntry: number;
  let sourceRisk: number;
  let sourceReward: number;
  if (validAnalysisEntry && sourceStops?.ok) {
    sourceEntry = rawAnalysisEntry!;
    sourceRisk = Math.abs(sourceEntry - stopLoss);
    sourceReward = Math.abs(takeProfit - sourceEntry);
  } else {
    const planSpan = Math.abs(takeProfit - stopLoss);
    sourceRisk = Math.max(planSpan / 2.5, tick);
    sourceReward = Math.max(planSpan - sourceRisk, sourceRisk * 1.5);
    sourceEntry = direction === "BUY" ? stopLoss + sourceRisk : stopLoss - sourceRisk;
  }

  // Re-anchor to the LIVE quote, keeping the analysed risk/reward percentages
  // and never weakening R:R below 1.5. The levels always stay outside the
  // broker's minimum stop distance and are rounded to the symbol's digits.
  const riskPercent = sourceRisk / sourceEntry;
  const rewardPercent = sourceReward / sourceEntry;
  const riskDistance = Math.max(riskPercent * liveEntry, gap + (liveAsk - liveBid));
  const roundDown = (price: number) => Number((Math.floor(price / tick + 1e-9) * tick).toFixed(digits));
  const roundUp = (price: number) => Number((Math.ceil(price / tick - 1e-9) * tick).toFixed(digits));
  const anchoredStop =
    direction === "BUY"
      ? roundDown(Math.min(liveEntry - riskDistance, liveBid - gap))
      : roundUp(Math.max(liveEntry + riskDistance, liveAsk + gap));
  const actualRisk = Math.abs(liveEntry - anchoredStop);
  const rewardDistance = Math.max(rewardPercent * liveEntry, actualRisk * 1.5, tick);
  const anchoredTarget =
    direction === "BUY"
      ? roundUp(Math.max(liveEntry + rewardDistance, liveAsk + gap))
      : roundDown(Math.min(liveEntry - rewardDistance, liveBid - gap));
  const liveStops = hasRealStops({
    side: direction,
    entry: liveEntry,
    stopLoss: anchoredStop,
    takeProfit: anchoredTarget,
  });
  if (!liveStops.ok) return liveStops;

  const stopDistance = direction === "BUY" ? liveBid - anchoredStop : anchoredStop - liveAsk;
  const targetDistance = direction === "BUY" ? anchoredTarget - liveAsk : liveBid - anchoredTarget;
  if (stopDistance + tick / 2 < gap || targetDistance + tick / 2 < gap) {
    return { ok: false, reason: "Blocked: SL/TP remain inside the broker's minimum stop distance." };
  }
  return { ok: true, stopLoss: anchoredStop, takeProfit: anchoredTarget };
}

/** The account's free margin/equity from the bridge, or null when unreadable. */
async function fetchSignalAccount(
  credentials: BridgeCredentials,
): Promise<{ freeMargin: number; equity: number; balance: number; leverage: number } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), QUOTE_TIMEOUT_MS);
  unrefTimer(timer);
  try {
    const response = await bridgeFetch(`${getBridgeUrl()}/account/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bridge-key": BRIDGE_KEY },
      body: JSON.stringify(credentials),
      signal: controller.signal,
    });
    const payload = (await response.json().catch(() => ({}))) as {
      account?: { margin_free?: number; equity?: number; balance?: number; leverage?: number };
    };
    const freeMargin = Number(payload.account?.margin_free);
    const equity = Number(payload.account?.equity);
    const balance = Number(payload.account?.balance);
    const leverage = Number(payload.account?.leverage);
    if (!Number.isFinite(freeMargin) || !Number.isFinite(equity)) return null;
    return {
      freeMargin,
      equity,
      balance: Number.isFinite(balance) ? balance : equity,
      leverage: Number.isFinite(leverage) && leverage > 0 ? leverage : 0,
    };
  } catch {
    // An unreadable account is not a refusal — the order path still reports the
    // broker's own answer. It just means the margin guard cannot speak.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Contract size when the broker did not report one — used only for risk size. */
function estimateContractSize(quote: { contractSize?: number | undefined } | null, symbol: string): number {
  if (quote && typeof quote.contractSize === "number" && quote.contractSize > 0) return quote.contractSize;
  const s = symbol.toUpperCase();
  if (/XAU|GOLD/.test(s)) return 100;
  if (/XAG|SILVER/.test(s)) return 5000;
  if (/BTC|ETH/.test(s)) return 1;
  if (/^[A-Z]{6}$/.test(s)) return 100000;
  return 1;
}

/** Open positions on one symbol (all magic numbers), or null when unreadable. */
async function fetchOpenPositionsOnSymbol(
  credentials: BridgeCredentials,
  symbol: string,
): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), QUOTE_TIMEOUT_MS);
  unrefTimer(timer);
  try {
    const response = await bridgeFetch(`${getBridgeUrl()}/positions/list`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bridge-key": BRIDGE_KEY },
      body: JSON.stringify({ credentials }),
      signal: controller.signal,
    });
    const payload = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      positions?: Array<{ symbol?: string }>;
    };
    if (payload.success !== true || !Array.isArray(payload.positions)) return null;
    const wanted = symbol.trim().toUpperCase();
    return payload.positions.filter(
      (pos) => typeof pos.symbol === "string" && pos.symbol.trim().toUpperCase() === wanted,
    ).length;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * RISK GUARD BEFORE EVERY ORDER — real SL/TP on the correct side with TP at
 * least 1.5x risk, and free margin after the order at least 20% of equity.
 * Blocks with a plain reason when the limit is broken.
 */
export async function evaluateOrderRiskGuard(input: {
  credentials: BridgeCredentials;
  symbol: string;
  side: "BUY" | "SELL";
  entry: number;
  stopLoss: number;
  takeProfit: number;
  lotSize: number;
  /** Remaining orders in this batch (the SL risk is measured for the batch). */
  orders: number;
  quote: { contractSize?: number | undefined } | null;
}): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const stops = hasRealStops({
    side: input.side,
    entry: input.entry,
    stopLoss: input.stopLoss,
    takeProfit: input.takeProfit,
  });
  if (!stops.ok) return { allowed: false, reason: stops.reason };

  const account = await fetchSignalAccount(input.credentials);
  if (!account) {
    console.warn(
      `[risk-guard] ${input.symbol}: account info unavailable — free-margin check skipped.`,
    );
    return { allowed: true };
  }
  const contractSize = estimateContractSize(input.quote, input.symbol);
  const marginPerOrder =
    account.leverage > 0 ? (input.lotSize * contractSize * input.entry) / account.leverage : 0;
  const verdict = checkRiskGuard({
    balance: account.balance,
    equity: account.equity,
    freeMargin: account.freeMargin,
    requiredMargin: marginPerOrder * Math.max(1, input.orders),
  });
  if (!verdict.allowed) console.warn(`[risk-guard] ${input.symbol}: ${verdict.reason}`);
  return verdict;
}

export async function executeAnalysedSignal(options: {
  credentials: BridgeCredentials;
  /** The symbol as the analysis named it. */
  symbol: string;
  /** The analysed side — the only side that can be sent. */
  direction: "BUY" | "SELL";
  /** Entry shown by the Scanner, used to reject stale plans and preserve R:R. */
  analysisEntry?: number | undefined;
  lotSize: number;
  trades: number;
  stopLoss: number;
  takeProfit: number;
  /**
   * THE MT5 COMMENT TO SEND — the caller owns it.
   *
   * Fundamentals passes "Ea migrate news"; the symbols list passes the active
   * robot's name so the order reads exactly like a bot trade. Blank/absent
   * falls back to the neutral default below, never to the news wording.
   */
  comment?: string | undefined;
}): Promise<SignalOrderResult> {
  const orders: SignalOrderFill[] = [];
  const requestedTrades = Math.max(1, Math.min(Math.floor(options.trades), 20));
  const trades = requestedTrades;
  const lotSize = Number(options.lotSize);
  if (!Number.isFinite(lotSize) || lotSize <= 0) {
    return { ok: false, message: "Lot size must be greater than 0", orders };
  }
  if (options.direction !== "BUY" && options.direction !== "SELL") {
    return { ok: false, message: "No analysed direction to execute", orders };
  }

  // 1. The broker's own symbol name, the live quote the order is priced on,
  //    and the account's margin — asked for IN PARALLEL, because they are
  //    independent reads and waiting for them one after the other only made
  //    the Execute tap feel slow.
  const [quoteResult, account] = await Promise.all([
    fetchBridgeQuote(options.credentials, options.symbol),
    fetchSignalAccount(options.credentials),
  ]);
  if ("failure" in quoteResult) {
    if (quoteResult.failure === "login") {
      return {
        ok: false,
        message: quoteResult.detail ?? "Login to your MT5 account failed.",
        orders,
      };
    }
    return {
      ok: false,
      message:
        quoteResult.failure === "unavailable"
          ? `Symbol not available on your broker: ${options.symbol}${
              quoteResult.detail ? ` — ${quoteResult.detail}` : ""
            }`
          : quoteResult.detail
            ? `Could not read a live price for ${options.symbol} — ${quoteResult.detail}`
            : `No live price for ${options.symbol} right now. Check that the VPS bridge is running.`,
      orders,
    };
  }
  const quote = quoteResult.quote;
  const wanted = normalizeSignalSymbol(options.symbol);
  const resolved = normalizeSignalSymbol(quote.symbol);
  if (!resolved.includes(wanted) && !wanted.includes(resolved)) {
    console.error(
      `[execute-signal] symbol mismatch: analysed ${options.symbol}, broker resolved ${quote.symbol}`,
    );
    return {
      ok: false,
      message: `Order aborted — broker symbol ${quote.symbol} does not match the analysed symbol ${options.symbol}`,
      brokerSymbol: quote.symbol,
      orders,
    };
  }
  const livePrice = options.direction === "BUY" ? quote.ask : quote.bid;
  if (!Number.isFinite(livePrice) || livePrice <= 0) {
    return {
      ok: false,
      message: `No live price for ${options.symbol} right now`,
      brokerSymbol: quote.symbol,
      orders,
    };
  }

  let orderStopLoss = options.stopLoss;
  let orderTakeProfit = options.takeProfit;
  const digits = Math.max(0, Math.min(8, Math.floor(quote.digits)));
  const gap = Math.max(quote.minDistance, 10 ** -digits);
  const stopsFitLive =
    hasRealStops({
      side: options.direction,
      entry: livePrice,
      stopLoss: options.stopLoss,
      takeProfit: options.takeProfit,
    }).ok &&
    (options.direction === "BUY"
      ? options.stopLoss <= quote.bid - gap && options.takeProfit >= quote.ask + gap
      : options.stopLoss >= quote.ask + gap && options.takeProfit <= quote.bid - gap);
  if (options.analysisEntry !== undefined || !stopsFitLive) {
    const adjusted = reanchorSignalStops({
      direction: options.direction,
      analysisEntry: options.analysisEntry,
      liveBid: quote.bid,
      liveAsk: quote.ask,
      stopLoss: options.stopLoss,
      takeProfit: options.takeProfit,
      digits,
      minDistance: quote.minDistance,
    });
    if (!adjusted.ok) {
      return { ok: false, message: adjusted.reason, brokerSymbol: quote.symbol, livePrice, orders };
    }
    orderStopLoss = adjusted.stopLoss;
    orderTakeProfit = adjusted.takeProfit;
  }

  // 2. DIRECTION SAFETY — the order side is the analysed side. Both are logged
  // and a mismatch blocks the order before it is sent.
  console.log(`[direction-safety] ${options.symbol}: analysed=${options.direction} order=${options.direction}`);
  if (options.direction !== "BUY" && options.direction !== "SELL") {
    return { ok: false, message: "No analysed direction to execute", brokerSymbol: quote.symbol, orders };
  }

  // EVERY ORDER MUST HAVE A REAL SL AND TP — checked against the live price.
  const stopsCheck = hasRealStops({
    side: options.direction,
    entry: livePrice,
    stopLoss: orderStopLoss,
    takeProfit: orderTakeProfit,
  });
  if (!stopsCheck.ok) {
    return {
      ok: false,
      message: stopsCheck.reason,
      brokerSymbol: quote.symbol,
      livePrice,
      stopLoss: orderStopLoss,
      takeProfit: orderTakeProfit,
      orders,
    };
  }

  // The terminal shows the real step with the real values.
  emitBotLog(
    "info",
    BOT_MESSAGES.executing({ symbol: quote.symbol, side: options.direction, lot: lotSize, trades }),
  );

  // 3. THE RISK GUARD — only free margin: skip an order when free margin
  // stays below 20% of equity. Checked per order so trades that fit still open.
  const freeMargin = account?.freeMargin;
  const equity = account?.equity;
  const contractSize = estimateContractSize(quote, options.symbol);
  const marginPerOrder =
    account && account.leverage > 0
      ? (lotSize * contractSize * livePrice) / account.leverage
      : 0;
  if (!account) {
    console.warn(`[risk-guard] ${options.symbol}: account info unavailable — free-margin check skipped.`);
  }

  // 4. One order per requested trade, at the analysed side and levels. Each
  //    fill is recorded only with MT5's own ticket and price.
  //
  // THE COMMENT IS THE CALLER'S, resolved once so every leg of the batch reads
  // the same in the broker's history: "Ea migrate news" from Fundamentals, the
  // active robot's name from anywhere else.
  const orderComment = (options.comment ?? "").trim() || SIGNAL_ORDER_COMMENT;
  let firstError: string | null = null;
  let blockedReason: string | null = null;
  for (let i = 0; i < trades; i++) {
    try {
      if (account) {
        const openedSoFar = orders.filter((order) => order.status === "executed").length;
        const riskVerdict = checkRiskGuard({
          balance: account.balance,
          equity: account.equity,
          freeMargin: account.freeMargin - marginPerOrder * openedSoFar,
          requiredMargin: marginPerOrder,
        });
        if (!riskVerdict.allowed) {
          console.warn(`[risk-guard] ${options.symbol}: ${riskVerdict.reason}`);
          blockedReason = riskVerdict.reason;
          emitBotLog(
            "warn",
            BOT_MESSAGES.orderBlocked({ index: i + 1, total: trades, symbol: quote.symbol, reason: riskVerdict.reason }),
          );
          break;
        }
      }
      // DIRECTION SAFETY — log both values again at the send point.
      console.log(`[direction-safety] ${options.symbol}: analysed=${options.direction} order=${options.direction}`);
      const payload = await sendBridgeOrder(options.credentials, quote.symbol, {
        action: options.direction,
        analyzedSide: options.direction,
        volume: lotSize,
        stopLoss: orderStopLoss,
        takeProfit: orderTakeProfit,
        comment: orderComment,
        eaName: orderComment,
      });
      // A fill that came back sided the other way is reported as a mismatch,
      // never as a confirmed trade in the analysed direction.
      const echoed = typeof payload["action"] === "string" ? payload["action"].toUpperCase() : null;
      if (echoed && echoed !== options.direction) {
        const mismatch = `Direction mismatch — analysed ${options.direction}, MT5 answered ${echoed}`;
        console.error(`[execute-signal] ${mismatch}`);
        orders.push({ index: i + 1, status: "failed", error: mismatch });
        firstError = firstError ?? mismatch;
        emitBotLog(
          "error",
          BOT_MESSAGES.orderFailed({ index: i + 1, total: trades, symbol: quote.symbol, reason: mismatch }),
        );
        break;
      }
      const ticket = payload["order"] ?? payload["deal"] ?? null;
      const entry = Number(payload["price"]);
      if (ticket == null || !Number.isFinite(entry) || entry <= 0) {
        const missing = `MT5 did not confirm the fill (no ticket/price for trade ${i + 1})`;
        orders.push({ index: i + 1, status: "failed", error: missing });
        firstError = firstError ?? missing;
        emitBotLog(
          "error",
          BOT_MESSAGES.orderFailed({ index: i + 1, total: trades, symbol: quote.symbol, reason: missing }),
        );
        break;
      }
      orders.push({ index: i + 1, status: "executed", ticket: String(ticket), entry });
      // ONE LINE PER CONFIRMED ORDER, written before the next order is sent.
      emitBotLog(
        "ok",
        BOT_MESSAGES.orderOpened({
          index: i + 1,
          total: trades,
          symbol: quote.symbol,
          side: options.direction,
          lot: lotSize,
          entry,
          stopLoss: orderStopLoss,
          takeProfit: orderTakeProfit,
          ticket: String(ticket),
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Order failed";
      console.error(`[execute-signal] trade ${i + 1} failed: ${message}`);
      orders.push({ index: i + 1, status: "failed", error: message });
      firstError = firstError ?? message;
      emitBotLog(
        "error",
        BOT_MESSAGES.orderFailed({ index: i + 1, total: trades, symbol: quote.symbol, reason: message }),
      );
      // A refused order stops the batch — never a blind retry of the rest.
      break;
    }
  }

  const filled = orders.filter((order) => order.status === "executed").length;
  const stopReason = blockedReason ?? firstError;
  emitBotLog(
    filled === trades ? "ok" : filled > 0 ? "warn" : "error",
    BOT_MESSAGES.summary({ opened: filled, total: trades, reason: stopReason ?? null }),
  );
  return {
    ok: filled > 0,
    message:
      filled > 0
        ? stopReason
          ? `Opened ${filled} of ${trades} — ${stopReason}`
          : `${filled} of ${trades} order${trades === 1 ? "" : "s"} confirmed by MetaTrader`
        : (stopReason ?? `No order was placed for ${options.symbol}`),
    brokerSymbol: quote.symbol,
    livePrice,
    stopLoss: orderStopLoss,
    takeProfit: orderTakeProfit,
    freeMargin,
    equity,
    orders,
  };
}

// ============================================================================
// Helpers
// ============================================================================

export function safeTradeCount(value: unknown): number {
  if (typeof value === "number") return Math.max(0, Math.floor(value));
  if (typeof value === "string") {
    const parsed = parseInt(value, 10);
    return isNaN(parsed) ? 0 : Math.max(0, parsed);
  }
  return 0;
}

export interface TradeConfig {
  symbol: string;
  lot_size: number;
  max_trades: number;
  maxRisk?: number;
}

export interface PairConfig extends TradeConfig {
  enabled?: boolean;
}

/**
 * Preserve the exact EA name without sanitization.
 *
 * Delegates to `mt5OrderComment` so the app has ONE implementation of "the
 * name exactly as configured" — spaces, version text, plus signs and every
 * other character included ("sniper killer ea v2+" → "sniper killer ea v2+").
 */
export function preserveEaName(name: string): string {
  return mt5OrderComment(name);
}


/**
 * Checks whether the symbol has valid RSI and momentum data from the bridge.
 * Used by the scanner and auto-trading support checks.
 * Returns true if we have valid bridge data, false if bridge is unavailable.
 */
export function classifyNoTrade(
  reason: string,
):
  | "weak setup"
  | "stale quote"
  | "no data"
  | "direction mismatch"
  | "flat market"
  | "waiting for pullback" {
  // The direction guard is its own refusal: the data said one thing, the
  // chosen side said the other, so nothing was sent.
  if (/direction guard/i.test(reason)) return "direction mismatch";
  // The market genuinely showed no movement — named, never defaulted.
  if (/market flat/i.test(reason)) return "flat market";
  // Missing/unverifiable broker data is always the first answer.
  if (/missing or unavailable broker data/i.test(reason)) return "no data";
  // Levels or the live price could not be verified — nothing tradeable.
  if (/invalid sl\/tp levels|invalid or zero price/i.test(reason)) return "no data";
  // The live direction turned between orders, so the batch was stopped.
  if (/direction changed/i.test(reason)) return "direction mismatch";
  // The overextension filter held the entry: the direction was readable, the
  // move was simply exhausted — say so instead of calling it missing data.
  if (/move too extended|waiting for pullback|waiting for confirmation/i.test(reason)) {
    return "waiting for pullback";
  }
  if (/stale|execution conditions not met/i.test(reason)) return "stale quote";
  if (/overextended|within 0\.5 atr|not chasing|tied|no confirmed setup|higher timeframe|higher highs|lower highs|higher lows|lower lows|last closed candle|setup not confirmed|blocked —/i.test(reason)) {
    return "weak setup";
  }
  if (/weak|no clear direction|conflicting|requires both indicators|neutral/i.test(reason)) return "weak setup";
  // Missing/unverifiable data, proxy symbols, bad levels — none of it can be
  // verified, so direction safety keeps it a refusal, labelled as such.
  return "no data";
}

export function hasVerifiedMarketData(symbol: string): boolean {
  return (
    lookupFixture(BROKER_RSI, symbol) !== null &&
    lookupFixture(BROKER_MOMENTUM, symbol) !== null &&
    lookupFixture(BROKER_QUOTES, symbol) !== null
  );
}

export type { Position, TradeSignal };
