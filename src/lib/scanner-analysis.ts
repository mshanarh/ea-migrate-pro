/**
 * THE SCANNER'S OWN ANALYSIS — RULES, NOT A MODEL.
 *
 * Everything here is computed from the broker's completed candles and its live
 * bid/ask: EMA 50/200, market structure (swing highs/lows), key levels, RSI(14),
 * ATR(14) and the last few candle bodies. There is no external AI call and no
 * API key anywhere on this path.
 *
 * THE SIDE IS NEVER HARDCODED. Factors carry different weights:
 *   1. Trend (EMA 50/200) — highest
 *   2. Price vs EMA 50
 *   3. RSI(14) momentum
 *   4. Last candle pattern
 *   5. Support/resistance position
 *
 * If the weighted scores tie, the tie is broken with real broker candles:
 *   1. Higher-timeframe trend (one timeframe up)
 *   2. Direction of the last 3 closed candles
 *   3. Price position between nearest support and resistance
 *
 * The result is always BUY or SELL with entry, stop and targets. Disagreement
 * lowers the confidence percentage and tag — the signal still carries levels.
 */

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

/** One timeframe up, used only to fetch candles for a weighted-score tie. */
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

export type ScannerCandle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
};

export type ScannerDirection = "BUY" | "SELL";
export type ScannerConfidence = "low" | "medium" | "high";

export type ScannerFactor = {
  name: string;
  lean: "BUY" | "SELL" | "NEUTRAL";
  weight: number;
  /** Plain words, with the real number the factor measured. */
  detail: string;
};

export type ScannerAnalysis = {
  symbol: string;
  timeframe: ScannerTimeframe;
  price: number | null;
  direction: ScannerDirection;
  confidence: ScannerConfidence;
  /** Weighted agreement of the factors behind the chosen side, 0–100. */
  confidencePercent: number;
  summary: string;
  analysis: string;
  entry: number | null;
  stopLoss: number | null;
  takeProfit1: number | null;
  takeProfit2: number | null;
  takeProfit3: number | null;
  atr: number | null;
  rsi: number | null;
  ema50: number | null;
  ema200: number | null;
  support: number | null;
  resistance: number | null;
  digits: number;
  /** Higher timeframe fetched for the tie-break, and its trend if readable. */
  higherTimeframe: ScannerTimeframe | null;
  higherTimeframeTrend: ScannerDirection | null;
  /** Which tie-break decided a tied score, or null when scores were not tied. */
  tieBreaker: "higher-timeframe" | "last-3-candles" | "support-resistance" | "final" | null;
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
};

/** 200 candles feed EMA 200, but a shorter broker history can still be read. */
export const MIN_SCANNER_CANDLES = 60;

function roundTo(value: number, digits: number): number {
  return Number(value.toFixed(Math.max(0, Math.min(8, digits))));
}

/** Decimals that show the instrument's own prices when the broker gave none. */
export function inferDigits(price: number): number {
  const abs = Math.abs(price);
  if (abs >= 1000) return 2;
  if (abs >= 100) return 2;
  if (abs >= 10) return 3;
  if (abs >= 1) return 4;
  if (abs >= 0.01) return 5;
  return 6;
}

function emaSeries(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i] ?? 0;
  let prev = seed / period;
  out[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    prev = (values[i] ?? 0) * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function wilderRSI(closes: number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const change = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    if (change >= 0) gain += change;
    else loss -= change;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < closes.length; i++) {
    const change = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function atr14(candles: ScannerCandle[], period = 14): number | null {
  if (candles.length < period + 1) return null;
  const ranges: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];
    if (!current || !previous) continue;
    ranges.push(
      Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close),
      ),
    );
  }
  if (ranges.length < period) return null;
  let value = 0;
  for (let i = 0; i < period; i++) value += ranges[i] ?? 0;
  value /= period;
  for (let i = period; i < ranges.length; i++) {
    value = (value * (period - 1) + (ranges[i] ?? 0)) / period;
  }
  return value;
}

type Swing = { index: number; price: number; kind: "high" | "low" };

/** Fractal swings: a bar is a swing when it is the extreme of its neighbours. */
function findSwings(candles: ScannerCandle[], wing = 2): Swing[] {
  const swings: Swing[] = [];
  for (let i = wing; i < candles.length - wing; i++) {
    const bar = candles[i];
    if (!bar) continue;
    let isHigh = true;
    let isLow = true;
    for (let j = i - wing; j <= i + wing; j++) {
      if (j === i) continue;
      const other = candles[j];
      if (!other) continue;
      if (other.high >= bar.high) isHigh = false;
      if (other.low <= bar.low) isLow = false;
    }
    if (isHigh) swings.push({ index: i, price: bar.high, kind: "high" });
    if (isLow) swings.push({ index: i, price: bar.low, kind: "low" });
  }
  return swings;
}

type LevelCluster = { price: number; touches: number };

/** Swing prices within a fraction of an ATR are one level, not many. */
function clusterLevels(swings: Swing[], tolerance: number): LevelCluster[] {
  const sorted = [...swings].sort((a, b) => a.price - b.price);
  const clusters: LevelCluster[] = [];
  for (const swing of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(swing.price - last.price) <= tolerance) {
      last.price = (last.price * last.touches + swing.price) / (last.touches + 1);
      last.touches += 1;
    } else {
      clusters.push({ price: swing.price, touches: 1 });
    }
  }
  return clusters;
}

type CandlePattern = { lean: "BUY" | "SELL" | "NEUTRAL"; name: string; sentence: string };

function readCandlePattern(candles: ScannerCandle[]): CandlePattern {
  const last = candles[candles.length - 1];
  const previous = candles[candles.length - 2];
  if (!last) {
    return { lean: "NEUTRAL", name: "none", sentence: "There are not enough candles to read a pattern." };
  }
  const range = last.high - last.low;
  const body = Math.abs(last.close - last.open);
  const upperWick = last.high - Math.max(last.open, last.close);
  const lowerWick = Math.min(last.open, last.close) - last.low;

  if (previous) {
    const bullishEngulfing =
      previous.close < previous.open &&
      last.close > last.open &&
      last.close >= previous.open &&
      last.open <= previous.close;
    const bearishEngulfing =
      previous.close > previous.open &&
      last.close < last.open &&
      last.close <= previous.open &&
      last.open >= previous.close;
    if (bullishEngulfing) {
      return {
        lean: "BUY",
        name: "bullish engulfing",
        sentence: "The last two candles print a bullish engulfing, so buyers took back the previous bar's whole range.",
      };
    }
    if (bearishEngulfing) {
      return {
        lean: "SELL",
        name: "bearish engulfing",
        sentence: "The last two candles print a bearish engulfing, so sellers took back the previous bar's whole range.",
      };
    }
  }

  if (range > 0) {
    if (lowerWick >= range * 0.55 && body <= range * 0.35 && last.close >= last.open) {
      return {
        lean: "BUY",
        name: "bullish rejection",
        sentence: `The last candle left a long lower wick (${lowerWick.toFixed(
          inferDigits(last.close),
        )}) and closed back up — buyers rejected the low.`,
      };
    }
    if (upperWick >= range * 0.55 && body <= range * 0.35 && last.close <= last.open) {
      return {
        lean: "SELL",
        name: "bearish rejection",
        sentence: `The last candle left a long upper wick (${upperWick.toFixed(
          inferDigits(last.close),
        )}) and closed back down — sellers rejected the high.`,
      };
    }
  }

  return {
    lean: "NEUTRAL",
    name: "no clear pattern",
    sentence: "The last candle is a plain body with no rejection wick or engulfing, so it adds no momentum signal.",
  };
}

/**
 * PUT ANY BROKER SERIES INTO THE ONE SHAPE THE ANALYSIS CAN READ.
 *
 * 1. Keep only finite OHLC rows.
 * 2. Sort by time ASCENDING (oldest first). The Ubuntu/mt5linux bridge can
 *    return the rows newest first; unsorted input flips EMA slope, structure,
 *    swing break and RSI into the opposite side.
 * 3. Drop duplicate timestamps (last row for a time wins).
 * 4. Drop the newest row — it is the still-forming candle and must not vote.
 */
export function prepareScannerCandles(
  candles: readonly ScannerCandle[],
  options: { dropForming?: boolean } = {},
): ScannerCandle[] {
  const dropForming = options.dropForming !== false;
  const clean = candles.filter(
    (candle) =>
      Number.isFinite(candle.time) &&
      Number.isFinite(candle.open) &&
      Number.isFinite(candle.high) &&
      Number.isFinite(candle.low) &&
      Number.isFinite(candle.close),
  );
  const ascending = [...clean].sort((a, b) => a.time - b.time);
  const unique: ScannerCandle[] = [];
  for (const candle of ascending) {
    const previous = unique[unique.length - 1];
    if (previous && previous.time === candle.time) {
      unique[unique.length - 1] = candle;
    } else {
      unique.push(candle);
    }
  }
  // The newest bar may still be forming, so only completed candles are used.
  return dropForming ? unique.slice(0, -1) : unique;
}

/** Read a higher-timeframe trend from its own completed broker candles. */
function readHigherTimeframeTrend(
  candles: ScannerCandle[],
  label: ScannerTimeframe,
): { lean: ScannerDirection; detail: string } | null {
  if (candles.length === 0) return null;
  const closes = candles.map((candle) => candle.close);
  const lastClose = closes[closes.length - 1];
  if (lastClose === undefined) return null;
  const ema50Series = emaSeries(closes, 50);
  const ema200Series = emaSeries(closes, 200);
  const ema50 = ema50Series[ema50Series.length - 1] ?? null;
  const ema200 = ema200Series[ema200Series.length - 1] ?? null;

  if (ema50 !== null && ema200 !== null && ema50 !== ema200) {
    const lean: ScannerDirection = ema50 > ema200 ? "BUY" : "SELL";
    return {
      lean,
      detail: `Higher timeframe ${label}: EMA 50 is ${ema50 > ema200 ? "above" : "below"} EMA 200.`,
    };
  }
  if (ema50 !== null && lastClose !== ema50) {
    const lean: ScannerDirection = lastClose > ema50 ? "BUY" : "SELL";
    return {
      lean,
      detail: `Higher timeframe ${label}: price is ${lastClose > ema50 ? "above" : "below"} EMA 50.`,
    };
  }
  return null;
}

/** Direction of the last three closed candles, from their real bodies. */
function readLastThreeDirection(candles: ScannerCandle[]): ScannerDirection | null {
  if (candles.length < 3) return null;
  const recent = candles.slice(-3);
  let net = 0;
  for (const candle of recent) net += candle.close - candle.open;
  if (net === 0) {
    const last = recent[recent.length - 1];
    const first = recent[0];
    if (last && first) net = last.close - first.open;
  }
  if (net > 0) return "BUY";
  if (net < 0) return "SELL";
  return null;
}

/** Closer to support = BUY, closer to resistance = SELL. */
function levelPositionDirection(
  price: number,
  support: number | null,
  resistance: number | null,
): ScannerDirection | null {
  if (support !== null && resistance !== null) {
    const toSupport = Math.abs(price - support);
    const toResistance = Math.abs(resistance - price);
    if (toSupport < toResistance) return "BUY";
    if (toResistance < toSupport) return "SELL";
    return null;
  }
  if (support !== null) return "BUY";
  if (resistance !== null) return "SELL";
  return null;
}

/** Short factor name used in the one-line explanation. */
function shortFactorName(name: string): string {
  switch (name) {
    case "Trend (EMA 50/200)":
      return "trend";
    case "Price vs EMA 50":
      return "EMA 50 price";
    case "RSI(14)":
      return "RSI";
    case "Candle pattern":
      return "candle pattern";
    case "Support/resistance":
      return "support/resistance";
    default:
      return name;
  }
}

/**
 * ANALYSE ONE SYMBOL FROM THE BROKER'S OWN CANDLES.
 *
 * `bid`/`ask` are the live quote; the analysis price is their mid, and when the
 * quote is unavailable the newest close is used and the entry is labelled
 * honestly in the analysis paragraph.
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

  const last = candles[candles.length - 1];
  const liveAsk = typeof input.ask === "number" && input.ask > 0 ? input.ask : null;
  const liveBid = typeof input.bid === "number" && input.bid > 0 ? input.bid : null;
  // The analysis price is the MID quote, never just the ask or the bid. The
  // entry itself still uses the live ask (BUY) or bid (SELL) for execution.
  const mid = liveAsk !== null && liveBid !== null ? (liveAsk + liveBid) / 2 : null;
  const reference = mid ?? liveAsk ?? liveBid ?? last?.close ?? 1;
  const price = Number.isFinite(reference) && reference > 0 ? reference : 1;
  const digits = input.digits ?? inferDigits(last?.close ?? price);

  const closes = candles.map((candle) => candle.close);
  const ema50Series = emaSeries(closes, 50);
  const ema200Series = emaSeries(closes, 200);
  const ema50 = ema50Series[ema50Series.length - 1] ?? null;
  const ema200 = ema200Series[ema200Series.length - 1] ?? null;
  const ema50Earlier = ema50Series[Math.max(0, ema50Series.length - 6)] ?? null;
  const ema200Earlier = ema200Series[Math.max(0, ema200Series.length - 6)] ?? null;
  const rsi = wilderRSI(closes, 14);
  const atr = atr14(candles, 14);
  const swings = findSwings(candles, 2).slice(-60);

  const factors: ScannerFactor[] = [];

  // ── 1. TREND: EMA 50 vs EMA 200 — the highest-weight factor ─────────────
  const ema50Above200 = ema50 !== null && ema200 !== null && ema50 > ema200;
  const ema50Below200 = ema50 !== null && ema200 !== null && ema50 < ema200;
  const trendLean: ScannerFactor["lean"] = ema50Above200 ? "BUY" : ema50Below200 ? "SELL" : "NEUTRAL";
  const slope50 = ema50 !== null && ema50Earlier !== null ? ema50 - ema50Earlier : null;
  factors.push({
    name: "Trend (EMA 50/200)",
    lean: trendLean,
    weight: SCANNER_FACTOR_WEIGHTS.trend,
    detail:
      ema50 !== null && ema200 !== null
        ? `EMA 50 (${fmt(ema50, digits)}) is ${
            ema50 > ema200 ? "above" : ema50 < ema200 ? "below" : "at"
          } EMA 200 (${fmt(ema200, digits)})${
            slope50 === null ? "" : `; EMA 50 has ${slope50 >= 0 ? "risen" : "fallen"} ${fmt(Math.abs(slope50), digits)} over five bars`
          }.`
        : "There are not enough completed candles for EMA 50/200, so the trend factor is neutral.",
  });

  // ── 2. PRICE VS EMA 50 ───────────────────────────────────────────────────
  const priceVsEma50Lean: ScannerFactor["lean"] =
    ema50 === null || price === ema50 ? "NEUTRAL" : price > ema50 ? "BUY" : "SELL";
  factors.push({
    name: "Price vs EMA 50",
    lean: priceVsEma50Lean,
    weight: SCANNER_FACTOR_WEIGHTS.priceVsEma50,
    detail:
      ema50 === null
        ? "EMA 50 is unavailable, so price position against it cannot vote."
        : `Price ${fmt(price, digits)} is ${price > ema50 ? "above" : price < ema50 ? "below" : "at"} EMA 50 (${fmt(ema50, digits)}).`,
  });

  // ── 3. RSI(14) MOMENTUM ──────────────────────────────────────────────────
  const rsiLean: ScannerFactor["lean"] =
    rsi === null ? "NEUTRAL" : rsi >= 55 ? "BUY" : rsi <= 45 ? "SELL" : "NEUTRAL";
  factors.push({
    name: "RSI(14)",
    lean: rsiLean,
    weight: SCANNER_FACTOR_WEIGHTS.rsi,
    detail:
      rsi === null
        ? "RSI(14) is unavailable."
        : `RSI(14) is ${rsi.toFixed(1)}${
            rsi >= 70
              ? " (overbought — a pullback is possible)"
              : rsi <= 30
                ? " (oversold — a bounce is possible)"
                : rsi >= 55
                  ? " and favours buyers"
                  : rsi <= 45
                    ? " and favours sellers"
                    : " — momentum is neutral"
          }.`,
  });

  // ── 4. LAST CANDLE PATTERN ───────────────────────────────────────────────
  const pattern = readCandlePattern(candles);
  factors.push({
    name: "Candle pattern",
    lean: pattern.lean,
    weight: SCANNER_FACTOR_WEIGHTS.candlePattern,
    detail: pattern.sentence,
  });

  // ── KEY LEVELS from swing points ─────────────────────────────────────────
  const swingHighs = swings.filter((swing) => swing.kind === "high").slice(-3);
  const swingLows = swings.filter((swing) => swing.kind === "low").slice(-3);
  const latestHigh = swingHighs[swingHighs.length - 1]?.price ?? null;
  const previousHigh = swingHighs[swingHighs.length - 2]?.price ?? null;
  const latestLow = swingLows[swingLows.length - 1]?.price ?? null;
  const previousLow = swingLows[swingLows.length - 2]?.price ?? null;
  const higherHigh = latestHigh !== null && previousHigh !== null && latestHigh > previousHigh;
  const higherLow = latestLow !== null && previousLow !== null && latestLow > previousLow;
  const lowerHigh = latestHigh !== null && previousHigh !== null && latestHigh < previousHigh;
  const lowerLow = latestLow !== null && previousLow !== null && latestLow < previousLow;
  const structureBull = higherHigh && higherLow;
  const structureBear = lowerHigh && lowerLow;

  const tolerance = (atr ?? Math.abs(price) * 0.001) * 0.4;
  const clusters = clusterLevels(swings, tolerance).filter((level) => level.touches >= 1);
  const supports = clusters.filter((level) => level.price < price).map((level) => level.price);
  const resistances = clusters.filter((level) => level.price > price).map((level) => level.price);
  const support = supports.length > 0 ? Math.max(...supports) : null;
  const resistance = resistances.length > 0 ? Math.min(...resistances) : null;
  const levelLean: ScannerFactor["lean"] =
    levelPositionDirection(price, support, resistance) ?? "NEUTRAL";

  // ── 5. SUPPORT/RESISTANCE POSITION ───────────────────────────────────────
  factors.push({
    name: "Support/resistance",
    lean: levelLean,
    weight: SCANNER_FACTOR_WEIGHTS.supportResistance,
    detail:
      support !== null || resistance !== null
        ? `Nearest support ${support === null ? "not found" : fmt(support, digits)} and nearest resistance ${
            resistance === null ? "not found" : fmt(resistance, digits)
          }. Price is ${
            levelLean === "BUY"
              ? "closer to support"
              : levelLean === "SELL"
                ? "closer to resistance"
                : "between them"
          }.`
        : "No clean swing support or resistance was found in the recent candles.",
  });

  const bullScore = factors.reduce((sum, factor) => sum + (factor.lean === "BUY" ? factor.weight : 0), 0);
  const bearScore = factors.reduce((sum, factor) => sum + (factor.lean === "SELL" ? factor.weight : 0), 0);
  const totalWeight = factors.reduce((sum, factor) => sum + factor.weight, 0);

  const higherRead = higherTimeframe
    ? readHigherTimeframeTrend(higherCandles, higherTimeframe)
    : null;
  const higherTimeframeTrend = higherRead?.lean ?? null;

  let direction: ScannerDirection;
  let tieBreaker: ScannerAnalysis["tieBreaker"] = null;
  let tieBreakDetail = "No tie-break was needed; the weighted scores decided the side.";

  if (bullScore > bearScore) {
    direction = "BUY";
  } else if (bearScore > bullScore) {
    direction = "SELL";
  } else {
    const lastThree = readLastThreeDirection(candles);
    const levelPosition = levelPositionDirection(price, support, resistance);
    if (higherRead) {
      direction = higherRead.lean;
      tieBreaker = "higher-timeframe";
      tieBreakDetail = `Weighted scores tied — ${higherRead.detail} It chose ${direction}.`;
    } else if (lastThree) {
      direction = lastThree;
      tieBreaker = "last-3-candles";
      tieBreakDetail = `Weighted scores tied — the last three closed candles point ${
        direction === "BUY" ? "up" : "down"
      }.`;
    } else if (levelPosition) {
      direction = levelPosition;
      tieBreaker = "support-resistance";
      tieBreakDetail = `Weighted scores tied — price is closer to ${
        direction === "BUY" ? "support" : "resistance"
      }.`;
    } else {
      // Every weighted factor is balanced or neutral. Use the last real
      // candle's body, then its close direction, so a side is always returned.
      if (last && last.close !== last.open) {
        direction = last.close > last.open ? "BUY" : "SELL";
      } else {
        const firstClose = candles[0]?.close;
        direction = last && firstClose !== undefined && last.close < firstClose ? "SELL" : "BUY";
      }
      tieBreaker = "final";
      tieBreakDetail = `Weighted scores tied — the last completed candle points ${
        direction === "BUY" ? "up" : "down"
      }.`;
    }
  }

  const winningScore = direction === "BUY" ? bullScore : bearScore;
  const confidencePercent =
    totalWeight > 0
      ? Math.max(0, Math.min(100, Math.round((winningScore / totalWeight) * 100)))
      : 0;
  const confidence: ScannerConfidence =
    confidencePercent >= 75 ? "high" : confidencePercent >= 60 ? "medium" : "low";

  const trendRead =
    ema50 !== null && ema200 !== null
      ? ema50Above200
        ? "UP"
        : ema50Below200
          ? "DOWN"
          : "SIDEWAYS"
      : "UNKNOWN";
  const emaPositionRead =
    ema50 !== null && ema200 !== null
      ? `Price ${fmt(price, digits)} is ${price > ema50 ? "above" : price < ema50 ? "below" : "at"} EMA 50 (${fmt(
          ema50,
          digits,
        )}) and ${price > ema200 ? "above" : price < ema200 ? "below" : "at"} EMA 200 (${fmt(ema200, digits)}); EMA 50 is ${
          ema50 > ema200 ? "above" : ema50 < ema200 ? "below" : "at"
        } EMA 200.`
      : `EMA 50 is ${ema50 === null ? "unavailable" : fmt(ema50, digits)} and EMA 200 is ${
          ema200 === null ? "unavailable" : fmt(ema200, digits)
        }.`;
  const rsiRead = rsi === null ? "RSI(14) is unavailable." : `RSI(14) is ${rsi.toFixed(1)}.`;
  const structureRead =
    latestHigh !== null && latestLow !== null
      ? structureBull
        ? "Higher highs and higher lows (bullish structure)."
        : structureBear
          ? "Lower highs and lower lows (bearish structure)."
          : "Mixed swings — no clear market structure."
      : "There are not enough swing points to read the structure.";
  const higherReadText = higherTimeframe
    ? higherRead
      ? ` Higher timeframe ${higherTimeframe} is ${higherRead.lean === "BUY" ? "UP" : "DOWN"}.`
      : ` Higher timeframe ${higherTimeframe} candles did not give a clear trend.`
    : "";
  const why = {
    trend: `Trend is ${trendRead} on ${timeframe}.${higherReadText}`,
    emaPosition: emaPositionRead,
    rsi: rsiRead,
    structure: structureRead,
    tieBreak: tieBreakDetail,
    bullScore,
    bearScore,
  };

  const directionWord = direction === "BUY" ? "up" : "down";
  const opposing = factors.filter((factor) => factor.lean !== "NEUTRAL" && factor.lean !== direction);
  const aligned = factors.filter((factor) => factor.lean === direction);
  const trendAligned = factors.find((factor) => factor.name === "Trend (EMA 50/200)")?.lean === direction;
  const levelAligned = factors.find((factor) => factor.name === "Support/resistance")?.lean === direction;
  const alignedPhrases: string[] = [];

  if (tieBreaker === "higher-timeframe" && higherTimeframe && !trendAligned) {
    alignedPhrases.push(`higher-timeframe trend ${directionWord} on ${higherTimeframe}`);
  }
  if (tieBreaker === "last-3-candles") {
    alignedPhrases.push(`last 3 candles point ${directionWord}`);
  }
  if (tieBreaker === "support-resistance" && !levelAligned) {
    alignedPhrases.push(`price closer to ${direction === "BUY" ? "support" : "resistance"}`);
  }
  for (const factor of aligned) {
    let phrase: string;
    switch (factor.name) {
      case "Trend (EMA 50/200)":
        phrase =
          higherTimeframe && higherTimeframeTrend === direction
            ? `trend ${directionWord} on ${timeframe} and ${higherTimeframe}`
            : `trend ${directionWord} on ${timeframe}`;
        break;
      case "Price vs EMA 50":
        phrase = `price ${direction === "BUY" ? "above" : "below"} EMA 50`;
        break;
      case "RSI(14)":
        phrase = `RSI favours ${direction === "BUY" ? "buyers" : "sellers"}`;
        break;
      case "Candle pattern":
        phrase = `${direction === "BUY" ? "bullish" : "bearish"} candle pattern`;
        break;
      case "Support/resistance":
        phrase = `closer to ${direction === "BUY" ? "support" : "resistance"}`;
        break;
      default:
        phrase = factor.name.toLowerCase();
    }
    if (!alignedPhrases.includes(phrase)) alignedPhrases.push(phrase);
  }
  const maxReasons = opposing.length > 0 ? 1 : 2;
  const reasons = alignedPhrases.slice(0, maxReasons);
  if (reasons.length === 0) reasons.push(`last candle points ${directionWord}`);
  const override =
    opposing.length > 0
      ? `, overrides ${opposing.map((factor) => shortFactorName(factor.name)).join(" and ")}`
      : "";
  const summary = `${direction}: ${reasons.join(", ")}${override}.`;

  // ── LEVELS: stop beyond the nearest swing or 1.5×ATR, TPs at R multiples ─
  const directionSign = direction === "BUY" ? 1 : -1;
  const entry = direction === "BUY" ? (liveAsk ?? price) : (liveBid ?? price);
  const tick = 10 ** -Math.max(0, Math.min(8, digits));
  const atrValue = atr ?? Math.abs(entry) * 0.002;
  const minStop = typeof input.minStopDistance === "number" ? Math.abs(input.minStopDistance) : 0;

  let stopDistance = atrValue * 1.5;
  const structuralLevel = direction === "BUY" ? support : resistance;
  if (structuralLevel !== null) {
    const structuralDistance = Math.abs(entry - structuralLevel) + atrValue * 0.25;
    if (structuralDistance > stopDistance && structuralDistance <= atrValue * 2.5) {
      stopDistance = structuralDistance;
    }
  }
  // Never inside the broker's minimum distance, never absurdly wide.
  stopDistance = Math.max(stopDistance, minStop);
  stopDistance = Math.min(stopDistance, Math.max(atrValue * 3, minStop));

  let stopLoss = roundTo(entry - directionSign * stopDistance, digits);
  if (stopLoss === roundTo(entry, digits)) {
    // A tiny ATR on a low-digit symbol must still leave a real stop distance.
    stopLoss = roundTo(entry - directionSign * Math.max(stopDistance, tick), digits);
  }
  const risk = Math.max(Math.abs(entry - stopLoss), tick);

  // A target can take the nearest level when it is a realistic 1R–2R away.
  const levelTarget =
    direction === "BUY"
      ? resistance !== null && resistance > entry && resistance - entry <= risk * 2
        ? resistance
        : null
      : support !== null && support < entry && entry - support <= risk * 2
        ? support
        : null;

  const firstTarget =
    levelTarget !== null && Math.abs(levelTarget - entry) >= risk * 0.8
      ? levelTarget
      : entry + directionSign * risk;
  const takeProfit1 = roundTo(firstTarget, digits);
  const minGap = Math.max(tick, risk * 0.05);
  let takeProfit2 = roundTo(firstTarget + directionSign * risk, digits);
  let takeProfit3 = roundTo(firstTarget + directionSign * risk * 2, digits);
  if (directionSign > 0) {
    if (takeProfit2 <= takeProfit1) takeProfit2 = roundTo(takeProfit1 + minGap, digits);
    if (takeProfit3 <= takeProfit2) takeProfit3 = roundTo(takeProfit2 + minGap, digits);
  } else {
    if (takeProfit2 >= takeProfit1) takeProfit2 = roundTo(takeProfit1 - minGap, digits);
    if (takeProfit3 >= takeProfit2) takeProfit3 = roundTo(takeProfit2 - minGap, digits);
  }

  return {
    symbol,
    timeframe,
    price,
    direction,
    confidence,
    confidencePercent,
    summary,
    analysis: summary,
    entry: roundTo(entry, digits),
    stopLoss,
    takeProfit1,
    takeProfit2,
    takeProfit3,
    atr,
    rsi,
    ema50,
    ema200,
    support,
    resistance,
    digits,
    higherTimeframe,
    higherTimeframeTrend,
    tieBreaker,
    candleCount: candles.length,
    firstCandleTime: candles[0]?.time ?? null,
    lastCandleTime: last?.time ?? null,
    lastClose: last?.close ?? null,
    bullScore,
    bearScore,
    factors,
    why,
  };
}

function fmt(value: number, digits: number): string {
  if (!Number.isFinite(value)) return "—";
  return value.toFixed(Math.max(0, Math.min(8, digits)));
}
