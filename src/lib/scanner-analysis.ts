/**
 * THE SCANNER'S ANALYSIS — the same shared rule engine as START, the scalp
 * loop and the bridge daemon (see src/lib/decision-engine.ts).
 *
 * No weighted tie-breakers, no forced side. Every condition for BUY (or its
 * SELL mirror) must be true, otherwise the result is NO TRADE with the reasons.
 * Levels and the full check list are always included.
 */

import {
  decideTrade,
  inferDigits,
  prepareEngineCandles,
  strengthLabel,
  type EngineCandle,
  type EngineFactor,
  type EngineStrength,
} from "./decision-engine";

export { inferDigits };

export const SCANNER_TIMEFRAMES = ["M1", "M5", "M15", "M30", "H1", "H4", "D1"] as const;

export type ScannerTimeframe = (typeof SCANNER_TIMEFRAMES)[number];

/** The bridge's own timeframe spelling for each scanner choice. */
export const BRIDGE_TIMEFRAME: Record<ScannerTimeframe, string> = {
  M1: "1m",
  M5: "5m",
  M15: "15m",
  M30: "30m",
  H1: "1h",
  H4: "4h",
  D1: "1d",
};

/** One timeframe up — the higher timeframe every signal is checked against. */
export const HIGHER_TIMEFRAME: Partial<Record<ScannerTimeframe, ScannerTimeframe>> = {
  M1: "M5",
  M5: "M15",
  M15: "M30",
  M30: "H1",
  H1: "H4",
  H4: "D1",
};

export const SCANNER_FACTOR_WEIGHTS = {
  trend: 3,
  priceVsEma50: 2.2,
  rsi: 1.6,
  candlePattern: 1.2,
  supportResistance: 0.8,
} as const;

export type ScannerCandle = EngineCandle;

export type ScannerDirection = "BUY" | "SELL";
export type ScannerConfidence = "low" | "medium" | "high";
export type ScannerStrength = EngineStrength;
export type ScannerFactor = EngineFactor;

export type ScannerAnalysis = {
  symbol: string;
  timeframe: ScannerTimeframe;
  price: number | null;
  direction: ScannerDirection;
  confidence: ScannerConfidence;
  /** Weighted agreement of the factors behind the chosen side, 0–100. */
  confidencePercent: number;
  /** Strong = all 6 rules pass; Moderate = most; Weak = only a few. */
  strength: ScannerStrength;
  /** Confirmation rules passed / total behind confidencePercent. */
  rulesPassed: number;
  rulesTotal: number;
  /** Short reason shown while a Moderate/Weak signal waits. Null when Strong. */
  shortReason: string | null;
  /** Only a Strong signal may be executed. */
  executable: boolean;
  /** The decision summary — never says NO TRADE. */
  summary: string;
  analysis: string;
  /** Every reason behind the decision. */
  reasons: string[];
  entry: number | null;
  stopLoss: number | null;
  takeProfit1: number | null;
  takeProfit2: number | null;
  takeProfit3: number | null;
  atr: number | null;
  rsi: number | null;
  ema20: number | null;
  ema50: number | null;
  ema200: number | null;
  support: number | null;
  resistance: number | null;
  digits: number;
  /** Higher timeframe the rules checked, and its trend if readable. */
  higherTimeframe: ScannerTimeframe | null;
  higherTimeframeTrend: "BUY" | "SELL" | null;
  /** Forced tie-breakers were removed. Always null. */
  tieBreaker: null;
  /** Debug facts behind the decision — shown collapsed under the result. */
  candleCount: number;
  firstCandleTime: number | null;
  lastCandleTime: number | null;
  lastClose: number | null;
  bullScore: number;
  bearScore: number;
  factors: ScannerFactor[];
  /** Plain-language facts for the collapsed "Why this signal" section. */
  why: {
    trend: string;
    emaPosition: string;
    rsi: string;
    structure: string;
    tieBreak: string;
    bullScore: number;
    bearScore: number;
  };
};

export type ScannerAnalyzeInput = {
  symbol: string;
  timeframe: ScannerTimeframe;
  /** Completed candles, oldest first. */
  candles: ScannerCandle[];
  /** Completed higher-timeframe candles (one timeframe up), oldest first. */
  higherTimeframeCandles?: readonly ScannerCandle[];
  bid?: number | null;
  ask?: number | null;
  digits?: number | null;
  /** The broker's minimum stop distance when it reported one. */
  minStopDistance?: number | null;
  /**
   * True when the caller already sorted, de-duplicated and dropped the
   * still-forming bar (for example fetchLiveCandles). Without it the newest
   * row is treated as the forming bar and dropped here.
   */
  candlesAreCompleted?: boolean;
  /** When ON, Moderate/Weak signals also get levels so they can be executed. */
  executeAllSignals?: boolean;
};

/** 200 candles feed EMA 200; shorter history can still be read as NO TRADE. */
export const MIN_SCANNER_CANDLES = 60;

/**
 * PUT ANY BROKER SERIES INTO THE ONE SHAPE THE ANALYSIS CAN READ.
 * Sort oldest-first, drop duplicate timestamps, and drop the forming bar.
 */
export function prepareScannerCandles(
  candles: readonly ScannerCandle[],
  options: { dropForming?: boolean } = {},
): ScannerCandle[] {
  return prepareEngineCandles(candles, options);
}

/**
 * ANALYSE ONE SYMBOL FROM THE BROKER'S OWN CANDLES.
 *
 * `bid`/`ask` are the live quote; the analysis price is their mid. The decision
 * comes from the shared engine: BUY only when every BUY rule is true, SELL only
 * when every SELL rule is true, otherwise NO TRADE with the reasons.
 */
export function analyzeScannerChart(input: ScannerAnalyzeInput): ScannerAnalysis {
  const { symbol, timeframe } = input;
  const candles = prepareScannerCandles(input.candles, {
    dropForming: input.candlesAreCompleted !== true,
  });
  const higherTimeframe = HIGHER_TIMEFRAME[timeframe] ?? null;
  const higherCandles = input.higherTimeframeCandles
    ? prepareScannerCandles(input.higherTimeframeCandles, { dropForming: false })
    : [];
  // On D1 there is no higher chart: the D1 series itself is the macro read.
  const higherForEngine = higherCandles.length > 0 ? higherCandles : timeframe === "D1" ? candles : [];
  const higherLabel = higherTimeframe ?? (timeframe === "D1" ? "D1" : null);

  const engine = decideTrade({
    symbol,
    timeframe,
    candles,
    higherTimeframeCandles: higherForEngine,
    higherTimeframeLabel: higherLabel,
    bid: input.bid ?? null,
    ask: input.ask ?? null,
    digits: input.digits ?? null,
    minStopDistance: input.minStopDistance ?? null,
    forceLevels: input.executeAllSignals === true,
  });

  // Every scan shows a side. When "Execute all signals" is OFF only a Strong
  // signal is executable; when ON, Moderate/Weak carry swing-based levels too.
  const direction: ScannerDirection = engine.side;
  const strength: ScannerStrength = engine.strength;
  const confidencePercent = engine.confidencePercent;
  const confidence: ScannerConfidence =
    strength === "STRONG" ? "high" : strength === "MODERATE" ? "medium" : "low";
  const hasLevels =
    engine.entry !== null &&
    engine.stopLoss !== null &&
    engine.takeProfit1 !== null &&
    engine.takeProfit2 !== null;
  const executable = engine.executable || (input.executeAllSignals === true && hasLevels);
  const shortReason = executable
    ? null
    : input.executeAllSignals === true
      ? (engine.shortReason ?? "Waiting for confirmation: broker data is incomplete").replace(
          /^Waiting for confirmation:\s*/,
          "Blocked: ",
        )
      : engine.shortReason;
  const summary = executable
    ? engine.executable
      ? engine.summary
      : `${direction} ${strengthLabel(strength)} — Execute all signals is ON.`
    : `${direction} ${strengthLabel(strength)} — ${shortReason ?? "Waiting for confirmation."}`;

  const trendRead =
    engine.ema50 !== null && engine.ema200 !== null
      ? engine.ema50 > engine.ema200
        ? "UP"
        : engine.ema50 < engine.ema200
          ? "DOWN"
          : "SIDEWAYS"
      : "UNKNOWN";
  const higherReadText =
    higherTimeframe || timeframe === "D1"
      ? ` Higher timeframe ${higherLabel ?? "—"} is ${
          engine.higherTimeframeTrend === "BUY"
            ? "bullish"
            : engine.higherTimeframeTrend === "SELL"
              ? "bearish"
              : "not clearly trending"
        }.`
      : "";
  const emaPositionRead =
    engine.ema50 !== null && engine.ema200 !== null && engine.price > 0
      ? `Price ${engine.price.toFixed(engine.digits)} is ${
          engine.price > engine.ema50 ? "above" : engine.price < engine.ema50 ? "below" : "at"
        } EMA 50 (${engine.ema50.toFixed(engine.digits)}) and ${
          engine.price > engine.ema200 ? "above" : engine.price < engine.ema200 ? "below" : "at"
        } EMA 200.`
      : `EMA 20 is ${engine.ema20 === null ? "unavailable" : engine.ema20.toFixed(engine.digits)}, EMA 50 is ${
          engine.ema50 === null ? "unavailable" : engine.ema50.toFixed(engine.digits)
        } and EMA 200 is ${engine.ema200 === null ? "unavailable" : engine.ema200.toFixed(engine.digits)}.`;
  const why = {
    trend: `Trend is ${trendRead} on ${timeframe}.${higherReadText}`,
    emaPosition: emaPositionRead,
    rsi: engine.rsi === null ? "RSI(14) is unavailable." : `RSI(14) is ${engine.rsi.toFixed(1)}.`,
    structure:
      engine.structure === "bullish"
        ? "Higher highs and higher lows (bullish structure)."
        : engine.structure === "bearish"
          ? "Lower highs and lower lows (bearish structure)."
          : "Mixed swings — no clear market structure.",
    tieBreak:
      "The side with more confirming rules is shown. Only Strong signals execute unless Execute all signals is ON.",
    bullScore: engine.bullScore,
    bearScore: engine.bearScore,
  };

  return {
    symbol,
    timeframe,
    price: engine.price > 0 ? engine.price : null,
    direction,
    confidence,
    confidencePercent,
    strength,
    rulesPassed: engine.rulesPassed,
    rulesTotal: engine.rulesTotal,
    shortReason,
    executable,
    summary,
    analysis: engine.analysis,
    reasons: engine.reasons,
    entry: engine.entry,
    stopLoss: engine.stopLoss,
    takeProfit1: engine.takeProfit1,
    takeProfit2: engine.takeProfit2,
    takeProfit3: engine.takeProfit3,
    atr: engine.atr,
    rsi: engine.rsi,
    ema20: engine.ema20,
    ema50: engine.ema50,
    ema200: engine.ema200,
    support: engine.support,
    resistance: engine.resistance,
    digits: engine.digits,
    higherTimeframe,
    higherTimeframeTrend: engine.higherTimeframeTrend,
    tieBreaker: null,
    candleCount: engine.candleCount,
    firstCandleTime: engine.firstCandleTime,
    lastCandleTime: engine.lastCandleTime,
    lastClose: engine.lastClose,
    bullScore: engine.bullScore,
    bearScore: engine.bearScore,
    factors: engine.factors,
    why,
  };
}
