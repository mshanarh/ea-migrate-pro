/**
 * THE SCANNER'S OWN ANALYSIS — RULES, NOT A MODEL.
 *
 * Everything here is computed from the broker's completed candles and its live
 * bid/ask: EMA 50/200, market structure (swing highs/lows), key levels, RSI(14),
 * ATR(14) and the last few candle bodies. There is no external AI call and no
 * API key anywhere on this path.
 *
 * THE SIDE IS NEVER HARDCODED. Factors vote; when they disagree the answer is
 * NO TRADE with the conflicting reasons, and no levels are produced at all.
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

export type ScannerCandle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
};

export type ScannerDirection = "BUY" | "SELL" | "NO_TRADE";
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
  summary: string;
  analysis: string;
  entry: number | null;
  stopLoss: number | null;
  takeProfit1: number | null;
  takeProfit2: number | null;
  takeProfit3: number | null;
  noTradeReason: string;
  atr: number | null;
  rsi: number | null;
  ema50: number | null;
  ema200: number | null;
  support: number | null;
  resistance: number | null;
  digits: number;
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
    bullScore: number;
    bearScore: number;
  };
};

export type ScannerAnalyzeInput = {
  symbol: string;
  timeframe: ScannerTimeframe;
  /** Completed candles, oldest first. */
  candles: ScannerCandle[];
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

  const last = candles[candles.length - 1];
  const digits = input.digits ?? inferDigits(last?.close ?? 1);
  const base: ScannerAnalysis = {
    symbol,
    timeframe,
    price: last?.close ?? null,
    direction: "NO_TRADE",
    confidence: "low",
    summary: "",
    analysis: "",
    entry: null,
    stopLoss: null,
    takeProfit1: null,
    takeProfit2: null,
    takeProfit3: null,
    noTradeReason: "",
    atr: null,
    rsi: null,
    ema50: null,
    ema200: null,
    support: null,
    resistance: null,
    digits,
    candleCount: candles.length,
    firstCandleTime: candles[0]?.time ?? null,
    lastCandleTime: last?.time ?? null,
    lastClose: last?.close ?? null,
    bullScore: 0,
    bearScore: 0,
    factors: [],
    why: {
      trend: "Not enough completed candles to read the trend.",
      emaPosition: "EMA 50 and EMA 200 are unavailable.",
      rsi: "RSI(14) is unavailable.",
      structure: "There are not enough swing points to read the structure.",
      bullScore: 0,
      bearScore: 0,
    },
  };

  if (candles.length < MIN_SCANNER_CANDLES || !last) {
    return {
      ...base,
      noTradeReason: `Only ${candles.length} completed ${timeframe} candles came back from the broker — at least ${MIN_SCANNER_CANDLES} are needed to read the trend and structure.`,
    };
  }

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

  const liveAsk = typeof input.ask === "number" && input.ask > 0 ? input.ask : null;
  const liveBid = typeof input.bid === "number" && input.bid > 0 ? input.bid : null;
  // The analysis price is the MID quote, never just the ask or the bid. The
  // entry itself still uses the live ask (BUY) or bid (SELL) for execution.
  const mid = liveAsk !== null && liveBid !== null ? (liveAsk + liveBid) / 2 : null;
  const reference = mid ?? liveAsk ?? liveBid ?? last.close;
  const price = reference;

  const factors: ScannerFactor[] = [];

  // ── TREND: EMA 50/200 position and slope ────────────────────────────────
  if (ema50 !== null && ema200 !== null) {
    const bull = price > ema50 && ema50 > ema200;
    const bear = price < ema50 && ema50 < ema200;
    factors.push({
      name: "Trend (EMA 50/200)",
      lean: bull ? "BUY" : bear ? "SELL" : "NEUTRAL",
      weight: 2,
      detail: `Price ${fmt(price, digits)} is ${
        price > ema50 ? "above" : "below"
      } EMA 50 (${fmt(ema50, digits)}) and ${
        price > ema200 ? "above" : "below"
      } EMA 200 (${fmt(ema200, digits)})${bull ? ", a fully bullish stack" : bear ? ", a fully bearish stack" : ", a mixed stack"}.`,
    });
  } else {
    factors.push({
      name: "Trend (EMA 50/200)",
      lean: "NEUTRAL",
      weight: 2,
      detail: "There are not enough completed candles for EMA 200, so the long-term trend cannot vote.",
    });
  }

  if (ema50 !== null && ema50Earlier !== null) {
    const slope50 = ema50 - ema50Earlier;
    const slope200 = ema200 !== null && ema200Earlier !== null ? ema200 - ema200Earlier : null;
    const rising = slope50 > 0 && (slope200 === null || slope200 >= 0);
    const falling = slope50 < 0 && (slope200 === null || slope200 <= 0);
    factors.push({
      name: "EMA slope",
      lean: rising ? "BUY" : falling ? "SELL" : "NEUTRAL",
      weight: 1.5,
      detail: `EMA 50 has ${slope50 >= 0 ? "risen" : "fallen"} ${fmt(
        Math.abs(slope50),
        digits,
      )} over the last five bars${slope200 === null ? "" : `, EMA 200 ${slope200 >= 0 ? "rises" : "falls"}`}.`,
    });
  }

  // ── STRUCTURE: higher highs/lows or lower highs/lows ────────────────────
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
  factors.push({
    name: "Structure",
    lean: structureBull ? "BUY" : structureBear ? "SELL" : "NEUTRAL",
    weight: 2,
    detail:
      latestHigh !== null && latestLow !== null
        ? `The last swing high is ${fmt(latestHigh, digits)} and the last swing low is ${fmt(
            latestLow,
            digits,
          )}: ${structureBull ? "higher highs and higher lows" : structureBear ? "lower highs and lower lows" : "the swings do not line up in one direction"}.`
        : "There are not enough clean swing points to read the structure.",
  });

  // ── KEY LEVELS from those same swing points ─────────────────────────────
  const tolerance = (atr ?? Math.abs(price) * 0.001) * 0.4;
  const clusters = clusterLevels(swings, tolerance).filter((level) => level.touches >= 1);
  const supports = clusters.filter((level) => level.price < price).map((level) => level.price);
  const resistances = clusters.filter((level) => level.price > price).map((level) => level.price);
  const support = supports.length > 0 ? Math.max(...supports) : null;
  const resistance = resistances.length > 0 ? Math.min(...resistances) : null;

  if (support !== null || resistance !== null) {
    factors.push({
      name: "Key levels",
      lean: "NEUTRAL",
      weight: 0,
      detail: `Nearest support ${support === null ? "not found" : fmt(support, digits)} and nearest resistance ${
        resistance === null ? "not found" : fmt(resistance, digits)
      } from the recent swing points.`,
    });
  }

  // ── MOMENTUM: RSI(14) and the last candles ──────────────────────────────
  if (rsi !== null) {
    factors.push({
      name: "RSI(14)",
      lean: rsi >= 55 ? "BUY" : rsi <= 45 ? "SELL" : "NEUTRAL",
      weight: 1,
      detail: `RSI(14) is ${rsi.toFixed(1)}${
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
  }

  const pattern = readCandlePattern(candles);
  factors.push({
    name: "Candle pattern",
    lean: pattern.lean,
    weight: pattern.lean === "NEUTRAL" ? 0.5 : 1,
    detail: pattern.sentence,
  });

  // Break of the most recent swing, the trader's own structural trigger.
  if (latestHigh !== null && latestLow !== null) {
    const breakingUp = price > latestHigh;
    const breakingDown = price < latestLow;
    factors.push({
      name: "Swing break",
      lean: breakingUp ? "BUY" : breakingDown ? "SELL" : "NEUTRAL",
      weight: 1,
      detail: breakingUp
        ? `Price ${fmt(price, digits)} is trading above the last swing high ${fmt(latestHigh, digits)}.`
        : breakingDown
          ? `Price ${fmt(price, digits)} is trading below the last swing low ${fmt(latestLow, digits)}.`
          : `Price ${fmt(price, digits)} is inside the last swing range ${fmt(latestLow, digits)} – ${fmt(latestHigh, digits)}.`,
    });
  }

  const bullScore = factors.reduce((sum, factor) => sum + (factor.lean === "BUY" ? factor.weight : 0), 0);
  const bearScore = factors.reduce((sum, factor) => sum + (factor.lean === "SELL" ? factor.weight : 0), 0);
  const bullCount = factors.filter((factor) => factor.lean === "BUY").length;
  const bearCount = factors.filter((factor) => factor.lean === "SELL").length;

  const direction: ScannerDirection =
    bullScore - bearScore >= 2.5 && bullScore >= 3.5 && bullCount >= 2
      ? "BUY"
      : bearScore - bullScore >= 2.5 && bearScore >= 3.5 && bearCount >= 2
        ? "SELL"
        : "NO_TRADE";

  const confidence: ScannerConfidence =
    direction === "NO_TRADE"
      ? "low"
      : direction === "BUY"
        ? bullCount >= 4 && bearCount === 0
          ? "high"
          : bullCount >= 3
            ? "medium"
            : "low"
        : bearCount >= 4 && bullCount === 0
          ? "high"
          : bearCount >= 3
            ? "medium"
            : "low";

  const trendRead =
    ema50 !== null && ema200 !== null
      ? price > ema50 && ema50 > ema200
        ? "UP"
        : price < ema50 && ema50 < ema200
          ? "DOWN"
          : "SIDEWAYS"
      : "UNKNOWN";
  const emaPositionRead =
    ema50 !== null && ema200 !== null
      ? `Price ${fmt(price, digits)} is ${price > ema50 ? "above" : "below"} EMA 50 (${fmt(
          ema50,
          digits,
        )}) and ${price > ema200 ? "above" : "below"} EMA 200 (${fmt(ema200, digits)}); EMA 50 is ${
          ema50 > ema200 ? "above" : "below"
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
  const why = {
    trend: `Trend is ${trendRead} on ${timeframe}.`,
    emaPosition: emaPositionRead,
    rsi: rsiRead,
    structure: structureRead,
    bullScore,
    bearScore,
  };

  const trendSentence =
    ema50 !== null && ema200 !== null
      ? `The trend reads ${
          price > ema50 && ema50 > ema200
            ? "up"
            : price < ema50 && ema50 < ema200
              ? "down"
              : "sideways"
        }: EMA 50 is ${fmt(ema50, digits)} and EMA 200 is ${fmt(ema200, digits)} on ${timeframe}.`
      : `EMA 50 is ${ema50 === null ? "unavailable" : fmt(ema50, digits)} and EMA 200 is ${
          ema200 === null ? "unavailable" : fmt(ema200, digits)
        } on ${timeframe}.`;
  const levelSentence =
    support !== null || resistance !== null
      ? `Nearest support sits at ${support === null ? "no clean swing low" : fmt(support, digits)} and nearest resistance at ${
          resistance === null ? "no clean swing high" : fmt(resistance, digits)
        }.`
      : "No clean swing support or resistance was found in the recent candles.";
  const rsiSentence = rsi === null ? "RSI(14) could not be computed." : `RSI(14) is ${rsi.toFixed(1)}.`;
  const atrSentence =
    atr === null
      ? "ATR(14) is unavailable, so no volatility-based stop can be set."
      : `ATR(14) is ${fmt(atr, digits)} (${((atr / price) * 100).toFixed(2)}% of price).`;

  if (direction === "NO_TRADE") {
    const conflict = factors
      .filter((factor) => factor.lean !== "NEUTRAL")
      .map((factor) => `${factor.lean} from ${factor.name}`)
      .join(", ");
    const reason =
      bullScore === 0 && bearScore === 0
        ? "No factor aligned: the trend, structure and momentum are all neutral, so there is no edge to trade."
        : `The factors conflict (${conflict || "none aligned"}) — bullish score ${bullScore.toFixed(
            1,
          )} against bearish score ${bearScore.toFixed(1)}. No trade is taken until they agree.`;
    return {
      ...base,
      price,
      direction: "NO_TRADE",
      confidence,
      summary: "No trade — the trend, structure and momentum do not agree.",
      analysis: [trendSentence, levelSentence, rsiSentence, atrSentence, pattern.sentence].join(" "),
      noTradeReason: reason,
      atr,
      rsi,
      ema50,
      ema200,
      support,
      resistance,
      candleCount: candles.length,
      firstCandleTime: candles[0]?.time ?? null,
      lastCandleTime: last.time,
      lastClose: last.close,
      bullScore,
      bearScore,
      factors,
      why,
    };
  }

  // ── LEVELS: stop beyond the nearest swing or 1.5×ATR, TPs at R multiples ─
  const directionSign = direction === "BUY" ? 1 : -1;
  const entry = direction === "BUY" ? (liveAsk ?? price) : (liveBid ?? price);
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

  const tick = 10 ** -Math.max(0, Math.min(8, digits));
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

  const firstTarget = levelTarget !== null && Math.abs(levelTarget - entry) >= risk * 0.8 ? levelTarget : entry + directionSign * risk;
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

  const summary =
    direction === "BUY"
      ? `Buy setup: ${bullCount} factors lean up — price is above the key EMAs with ${pattern.name} on the last candles, aiming at ${fmt(takeProfit1, digits)}.`
      : `Sell setup: ${bearCount} factors lean down — price is below the key EMAs with ${pattern.name} on the last candles, aiming at ${fmt(takeProfit1, digits)}.`;

  const analysis = [
    `${trendSentence} EMA 50 is ${ema50 !== null && ema50 - (ema50Earlier ?? ema50) >= 0 ? "rising" : "falling"}.`,
    `Structure: ${latestHigh !== null && latestLow !== null ? `last swing high ${fmt(latestHigh, digits)}, last swing low ${fmt(latestLow, digits)} — ${structureBull ? "higher highs and higher lows" : structureBear ? "lower highs and lower lows" : "mixed swings"}` : "not enough swing points"}. ${levelSentence}`,
    `${rsiSentence} ${pattern.sentence}`,
    `${atrSentence} Entry ${fmt(entry, digits)} uses the broker's live ${direction === "BUY" ? "ask" : "bid"}; the stop at ${fmt(stopLoss, digits)} is ${(stopDistance / atrValue).toFixed(1)}× ATR away${
      structuralLevel !== null && Math.abs(entry - structuralLevel) + atrValue * 0.25 >= atrValue * 1.5
        ? `, beyond the ${direction === "BUY" ? "support" : "resistance"} at ${fmt(structuralLevel, digits)}`
        : ""
    }. Targets sit at 1R, 2R and 3R: ${fmt(takeProfit1, digits)}, ${fmt(takeProfit2, digits)} and ${fmt(takeProfit3, digits)}.`,
  ].join(" ");

  return {
    ...base,
    price,
    direction,
    confidence,
    summary,
    analysis,
    entry: roundTo(entry, digits),
    stopLoss,
    takeProfit1,
    takeProfit2,
    takeProfit3,
    noTradeReason: "",
    atr,
    rsi,
    ema50,
    ema200,
    support,
    resistance,
    digits,
    candleCount: candles.length,
    firstCandleTime: candles[0]?.time ?? null,
    lastCandleTime: last.time,
    lastClose: last.close,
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
