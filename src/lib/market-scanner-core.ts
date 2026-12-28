// ============================================================================
// Market Scanner Core - Symbol Mapping & Broker Data Verification
// ============================================================================
// This module ensures scanner and auto-trading use the SAME verified analysis
// and that broker symbols are never confused with proxy/synthetic tickers.
// ============================================================================

import {
  formatSignalWait,
  hasVerifiedMarketData,
  resolveTradeDirection,
  type AnalysisResult,
  type TradeDecision,
} from "./auto-trade";
import { strengthLabel } from "./decision-engine";

// ============================================================================
// Symbol Mapping Configuration
// ============================================================================

// Public feed tickers (from chart providers, news feeds, etc.) to broker symbols
// ONLY includes mappings to verified broker symbols
export const PUBLIC_FEED_MAPPINGS: Record<string, string> = {
  // NASDAQ -> User's actual broker symbol (NOT NQ=F proxy)
  "NASDAQ": "HW_100",
  "NASDAQ100": "HW_100",
  "US100": "HW_100",
  "NDX": "HW_100",

  // Other mappings would be added for actual broker symbols
  // Example: "EURUSD": "EURUSD" (direct match)
};

// Symbols that are synthetic/proxy and should NEVER be traded directly
export const PROXY_SYMBOLS: Set<string> = new Set([
  "NQ=F",    // NASDAQ futures proxy
  "ES=F",    // S&P 500 futures proxy
  "YM=F",    // Dow futures proxy
  "CL=F",    // Crude oil futures proxy
  "GC=F",    // Gold futures proxy
  "HG=F",    // Copper futures proxy
  "DXY",     // Dollar index (often synthetic)
  "VIX",     // Volatility index (often synthetic)
  "NDX",     // Nasdaq index (requires broker symbol mapping)
  "SPX",     // S&P index (requires broker symbol mapping)
]);

// ============================================================================
// Shared Analysis Cache - ONE result for scanner AND auto-trading
// ============================================================================

const analysisCache = new Map<string, AnalysisResult>();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/** The cache key includes BOTH the symbol and the timeframe, so one
 *  symbol/timeframe can never answer another's analysis. */
function analysisCacheKey(symbol: string, timeframe?: string | null): string {
  return `${symbol.toUpperCase().trim()}|${(timeframe ?? "").toLowerCase().trim()}`;
}

export function getSharedAnalysis(symbol: string, timeframe?: string | null): AnalysisResult | undefined {
  const key = analysisCacheKey(symbol, timeframe);
  const cached = analysisCache.get(key);
  if (!cached) return undefined;

  // Check freshness
  if (Date.now() - cached.timestamp > CACHE_TTL_MS) {
    analysisCache.delete(key);
    return undefined;
  }

  return cached;
}

export function setSharedAnalysis(result: AnalysisResult, timeframe?: string | null): void {
  const key = analysisCacheKey(result.symbol, timeframe ?? result.timeframe);
  analysisCache.set(key, result);
  console.log(`[scanner-core] Shared analysis cached for ${result.symbol} ${timeframe ?? result.timeframe}: ${result.direction.type} (${result.strength})`);
}

export function invalidateAnalysis(symbol: string, timeframe?: string | null): void {
  const normalized = symbol.toUpperCase().trim();
  if (timeframe !== undefined) {
    analysisCache.delete(analysisCacheKey(normalized, timeframe));
  } else {
    for (const key of [...analysisCache.keys()]) {
      if (key.startsWith(`${normalized}|`)) analysisCache.delete(key);
    }
  }
  console.log(`[scanner-core] Analysis invalidated for ${symbol}`);
}

// ============================================================================
// Symbol Resolution & Verification
// ============================================================================

export interface SymbolResolution {
  publicTicker: string;
  brokerSymbol: string;
  verified: boolean;
  source: "direct_broker" | "verified_mapping" | "unverified" | "proxy_blocked";
  error?: string;
}

export function resolveSymbol(publicTicker: string, brokerSymbol?: string): SymbolResolution {
  const normalizedPublic = publicTicker.toUpperCase().trim();

  // If no broker symbol provided, treat public ticker as broker symbol
  if (!brokerSymbol) {
    // Check if it's a proxy symbol
    if (PROXY_SYMBOLS.has(normalizedPublic)) {
      return {
        publicTicker: normalizedPublic,
        brokerSymbol: normalizedPublic,
        verified: false,
        source: "proxy_blocked",
        error: `Symbol ${normalizedPublic} is a proxy/synthetic ticker. Trading blocked.`,
      };
    }
    return {
      publicTicker: normalizedPublic,
      brokerSymbol: normalizedPublic,
      verified: true,
      source: "direct_broker",
    };
  }

  const normalizedBroker = brokerSymbol.toUpperCase().trim();

  // Check if broker symbol is a proxy
  if (PROXY_SYMBOLS.has(normalizedBroker)) {
    return {
      publicTicker: normalizedPublic,
      brokerSymbol: normalizedBroker,
      verified: false,
      source: "proxy_blocked",
      error: `Broker symbol ${normalizedBroker} is a proxy/synthetic ticker. Cannot trade. Use actual broker symbol.`,
    };
  }

  // Check if there's a verified mapping
  const mappedBroker = PUBLIC_FEED_MAPPINGS[normalizedPublic];
  if (mappedBroker) {
    if (mappedBroker === normalizedBroker) {
      return {
        publicTicker: normalizedPublic,
        brokerSymbol: normalizedBroker,
        verified: true,
        source: "verified_mapping",
      };
    }
    return {
      publicTicker: normalizedPublic,
      brokerSymbol: normalizedBroker,
      verified: false,
      source: "unverified",
      error: `Mapping mismatch: ${normalizedPublic} maps to ${mappedBroker} but received ${normalizedBroker}`,
    };
  }

  // No mapping - treat as direct if they match
  if (normalizedPublic === normalizedBroker) {
    return {
      publicTicker: normalizedPublic,
      brokerSymbol: normalizedBroker,
      verified: true,
      source: "direct_broker",
    };
  }

  // Unverified mapping
  return {
    publicTicker: normalizedPublic,
    brokerSymbol: normalizedBroker,
    verified: false,
    source: "unverified",
    error: `No verified mapping from ${normalizedPublic} to ${normalizedBroker}. Trading blocked.`,
  };
}

// ============================================================================
// Scanner Analysis - Uses SAME logic as auto-trade
// ============================================================================

export interface ScannerResult {
  symbol: string;
  direction: TradeDecision;
  analysis: AnalysisResult;
  chartRead: "bullish" | "bearish" | "neutral";
  confidence: number; // 0-100
  timestamp: number;
}

export async function analyzeChartForScanner(
  symbol: string,
  options: { requireExecutionReady?: boolean } = {},
): Promise<ScannerResult> {
  const { requireExecutionReady = true } = options;

  console.log(`[scanner-core] Analyzing chart for ${symbol}...`);

  // Use the SAME resolveTradeDirection as auto-trade
  const analysis = await import("./auto-trade").then((mod) =>
    mod.resolveTradeDirection(symbol, { requireExecutionReady, rejectProxyData: true }),
  );

  // Cache the result for auto-trading to use
  setSharedAnalysis(analysis);

  const display = analysis.signal ?? null;
  const side = display?.side ?? (analysis.direction.type === "SELL" ? "SELL" : "BUY");
  const chartRead: "bullish" | "bearish" | "neutral" = side === "BUY" ? "bullish" : "bearish";
  const confidence = display?.confidencePercent ?? 0;

  console.log(
    `[scanner-core] ${symbol}: ${chartRead} (${confidence}%), ${side} ${display ? strengthLabel(display.strength) : "Weak"}`,
  );

  return {
    symbol,
    direction: analysis.direction,
    analysis,
    chartRead,
    confidence,
    timestamp: Date.now(),
  };
}

// ============================================================================
// Validation Helpers
// ============================================================================

export function isSymbolSupported(symbol: string): { supported: boolean; error?: string } {
  const normalized = symbol.toUpperCase().trim();
  // The refusal quotes the symbol exactly as the EA spells it.
  const label = symbol.trim();

  // Check if it's a proxy symbol
  if (PROXY_SYMBOLS.has(normalized)) {
    return {
      supported: false,
      error: `${label} is a proxy/synthetic symbol. Use actual broker symbol.`,
    };
  }

  // Data-driven, not a hard-coded whitelist: XAUUSD, US30 and every other
  // symbol with verified RSI/momentum/quote data are supported; only symbols
  // with NO verified data report unsupported (and stay blocked by direction
  // safety).
  if (!hasVerifiedMarketData(symbol)) {
    return {
      supported: false,
      error: `No verified market data for ${label}.`,
    };
  }

  return { supported: true };
}

export function validateAnalysisForExecution(analysis: AnalysisResult): {
  valid: boolean;
  reason?: string;
} {
  if (analysis.direction.type !== "BUY" && analysis.direction.type !== "SELL") {
    return { valid: false, reason: analysis.direction.reason };
  }

  if (!analysis.executionReady) {
    return { valid: false, reason: "Analysis not execution-ready" };
  }

  // Every displayed BUY/SELL executes when it has real SL/TP levels.
  const direction = analysis.direction;
  if (
    !(direction.entry > 0) ||
    !(direction.sl > 0) ||
    !(direction.tp > 0) ||
    analysis.signal?.executable === false
  ) {
    return {
      valid: false,
      reason: analysis.signal?.shortReason ?? formatSignalWait(analysis.signal, analysis.reason),
    };
  }

  if (analysis.source !== "mt5_broker") {
    return {
      valid: false,
      reason: `Data source is ${analysis.source}, requires mt5_broker`,
    };
  }

  return { valid: true };
}

// ============================================================================
// Scanner Integration - analyzeMarket for ChartScanner component
// ============================================================================

export interface ScannerAnalysis {
  symbol: string;
  /** Every scan shows a side — BUY or SELL, never "NO TRADE". */
  signal: "BUY" | "SELL";
  entry: number;
  stopLoss: number;
  takeProfit: number;
  riskReward: string;
  confidence: number;
  confidencePercent: number;
  strength: "WEAK" | "MODERATE" | "STRONG";
  shortReason: string | null;
  /** True whenever the displayed side has SL/TP levels. */
  executable: boolean;
  executionReady: boolean;
  dataSource: string;
  livePrice: number;
  lastCandle: {
    open: number;
    high: number;
    low: number;
    close: number;
  } | null;
  candleCount: number;
  timeframe: string;
  readouts: Array<{ label: string; value: string; bullish?: boolean | null }>;
  reasons: string[];
  dataStatus: "ok" | "no-data";
}

export interface AnalyzeMarketRequest {
  symbol: string;
  timeframe: string;
}

export interface AnalyzeMarketResult {
  ok: boolean;
  analysis?: ScannerAnalysis;
  message?: string;
}

/**
 * THE EXECUTION GATE — one place that answers "may this plan be sent to MT5?".
 *
 * STRONG + verified data → EXECUTE. Moderate and Weak show their side and the
 * short waiting reason with execution disabled. A genuine bug/timeout/bridge
 * failure never reaches this gate — it stays an ERROR upstream.
 */
export type ExecutionGate = {
  allowed: boolean;
  /** Headline shown in place of the Execute button. */
  headline: string;
  /** One-line explanation of the refusal kind. */
  hint: string;
  /** The engine's specific reason (missing indicators, weak signal…). */
  reason: string;
};

const GATE_HINTS = {
  "weak setup": "The setup did not confirm — no order is sent. See the reasons above.",
  "no data": "This symbol's market data cannot be verified — execution is disabled.",
  "stale quote": "The quote is stale — scan again for fresh levels.",
  "direction mismatch":
    "The chosen side disagreed with the recent candle trend — no order is sent. The closes that disagreed are in the reasons above.",
  "flat market": "The market shows no net movement in either direction — no order is sent.",
  "waiting for pullback":
    "The direction is readable but the move is exhausted — the entry waits for a pullback and a confirming candle instead of chasing it.",
} as const;

export function executionGate(analysis: ScannerAnalysis): ExecutionGate {
  const reason = analysis.reasons.join(" ");
  if (
    analysis.signal &&
    analysis.executable &&
    analysis.executionReady &&
    analysis.dataStatus === "ok"
  ) {
    console.log(
      `[gate] ${analysis.symbol}: EXECUTE ${analysis.signal} (${strengthLabel(analysis.strength)}, verified data)`,
    );
    return { allowed: true, headline: `EXECUTE ${analysis.signal}`, hint: "", reason };
  }
  const blocked = analysis.shortReason ?? "Blocked: no executable SL/TP levels";
  const headline = `${analysis.signal} ${strengthLabel(analysis.strength)} — ${blocked}`;
  console.warn(`[gate] ${analysis.symbol}: ${headline}`);
  return {
    allowed: false,
    headline,
    hint: "Every displayed BUY/SELL signal executes when it has real SL/TP levels.",
    reason,
  };
}

/**
 * Analyze market for scanner - uses the same safety logic as auto-trade
 * but returns the scanner-specific format expected by ChartScanner component
 */
export async function analyzeMarket(request: AnalyzeMarketRequest): Promise<AnalyzeMarketResult> {
  const { symbol, timeframe } = request;

  try {
    // Use the same resolveTradeDirection as auto-trade for consistency
    const analysis = await resolveTradeDirection(symbol, {
      requireExecutionReady: true,
      rejectProxyData: true,
    });

    const readouts = [
      { label: "RSI 15m", value: analysis.rsi15m?.toFixed(1) ?? "—" },
      { label: "RSI 1h", value: analysis.rsi1h?.toFixed(1) ?? "—" },
      { label: "Momentum 15m", value: analysis.momentum15m?.toFixed(2) ?? "—" },
      { label: "Momentum 1h", value: analysis.momentum1h?.toFixed(2) ?? "—" },
    ];

    const display = analysis.signal ?? null;
    const fallbackSide: "BUY" | "SELL" =
      analysis.direction.type === "SELL" ? "SELL" : "BUY";
    const side: "BUY" | "SELL" = display?.side ?? fallbackSide;
    const strength: ScannerAnalysis["strength"] =
      display?.strength ??
      (analysis.strength === "strong"
        ? "STRONG"
        : analysis.strength === "moderate"
          ? "MODERATE"
          : "WEAK");
    const levels = analysis.direction.type !== "NO_TRADE" ? analysis.direction : null;
    const levelsReady =
      levels !== null &&
      Number.isFinite(levels.entry) &&
      Number.isFinite(levels.sl) &&
      Number.isFinite(levels.tp) &&
      levels.entry > 0 &&
      levels.sl > 0 &&
      levels.tp > 0;
    const executable =
      analysis.direction.type !== "NO_TRADE" &&
      levelsReady &&
      analysis.executionReady &&
      analysis.source === "mt5_broker" &&
      display?.executable !== false;
    const shortReason =
      display?.shortReason ??
      (executable
        ? null
        : `Blocked: ${
            analysis.direction.type === "NO_TRADE" ? analysis.direction.reason : analysis.reason
          }`);
    const confidencePercent = display?.confidencePercent ?? 0;

    // A blocked signal is still a scan result with a side, strength and short
    // reason — never an error and never "NO TRADE".
    if (!executable) {
      const waitText = formatSignalWait(display, analysis.direction.reason);
      console.warn(`[scanner] ${symbol}: ${waitText}`);
      return {
        ok: true,
        analysis: {
          symbol: analysis.symbol,
          signal: side,
          entry: 0,
          stopLoss: 0,
          takeProfit: 0,
          riskReward: "—",
          confidence: confidencePercent,
          confidencePercent,
          strength,
          shortReason: shortReason ?? `Blocked: ${analysis.direction.reason}`,
          executable: false,
          executionReady: false,
          dataSource: analysis.source === "mt5_broker" ? "MT5 Broker" : "No verified data",
          livePrice: 0,
          lastCandle: null,
          candleCount: 0,
          timeframe: "1h",
          readouts,
          reasons: [formatSignalWait(display, analysis.direction.reason), analysis.direction.reason],
          dataStatus: analysis.source === "mt5_broker" ? "ok" : "no-data",
        },
      };
    }

    const direction = analysis.direction as { type: "BUY" | "SELL"; entry: number; sl: number; tp: number };

    const scannerAnalysis: ScannerAnalysis = {
      symbol: analysis.symbol,
      signal: side,
      entry: direction.entry,
      stopLoss: direction.sl,
      takeProfit: direction.tp,
      riskReward: "1:2",
      confidence: confidencePercent,
      confidencePercent,
      strength,
      shortReason: null,
      executable: true,
      executionReady: analysis.executionReady,
      dataSource: analysis.source === "mt5_broker" ? "MT5 Broker" : "Estimated",
      livePrice: direction.entry,
      lastCandle: null,
      candleCount: 0,
      timeframe: "1h",
      readouts,
      reasons: [analysis.reason],
      dataStatus: "ok",
    };

    console.log(
      `[scanner] ${symbol}: ${scannerAnalysis.signal} grade=${strength} executionReady=${analysis.executionReady} — ${analysis.reason}`,
    );

    return {
      ok: true,
      analysis: scannerAnalysis,
    };
  } catch (error) {
    // Only genuine failures (exceptions) land here — analysis refusals above
    // return `ok:true` with a NO TRADE analysis.
    const message = error instanceof Error ? error.message : "Analysis failed";
    console.error(`[scanner] ${symbol}: ERROR — ${message}`);
    return { ok: false, message };
  }
}
