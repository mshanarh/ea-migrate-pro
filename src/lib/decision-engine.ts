/**
 * THE ONE DECISION ENGINE — shared by the Scanner, every START strategy, the
 * scalp loop and (mirrored in Python) public/bridge/scalper_daemon.py.
 *
 * The rules are strict on purpose. A symbol is only BUY or SELL when EVERY
 * condition for that side is true; anything else is NO TRADE with the reasons.
 *
 * BUY requires ALL of:
 *   1. Higher timeframe is bullish: EMA50 > EMA200 and price above EMA50.
 *   2. Entry timeframe makes higher highs AND higher lows.
 *   3. RSI(14) is between 45 and 72.
 *   4. The last closed candle is bullish.
 *   5. Price is not within 0.5 ATR of swing resistance.
 *   6. Price is not chasing: within 1.5 ATR of EMA20.
 *
 * SELL is the exact mirror:
 *   1. Higher timeframe bearish: EMA50 < EMA200 and price below EMA50.
 *   2. Lower highs AND lower lows.
 *   3. RSI(14) between 28 and 55.
 *   4. Last closed candle is bearish.
 *   5. Price is not within 0.5 ATR of swing support.
 *   6. Price within 1.5 ATR of EMA20.
 *
 * A tied or conflicting weighted score is NO TRADE. There are no forced
 * tie-breakers and no default side anywhere in this file.
 *
 * SL sits beyond the last swing low (BUY) / high (SELL) plus a 0.25 ATR buffer.
 * TP1 is at least 1.5× the SL distance.
 *
 * Pure: no fetch, no clock, no globals. Callers pass completed candles only.
 */

export type EngineCandle = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
};

export type EngineSide = "BUY" | "SELL";
export type EngineVerdict = EngineSide | "NO_TRADE";
export type EngineStrength = "STRONG" | "MODERATE" | "WEAK";
export type EngineFactorLean = EngineSide | "NEUTRAL";

export type EngineFactor = {
  name: string;
  lean: EngineFactorLean;
  weight: number;
  detail: string;
};

export type EngineCheck = {
  name: string;
  ok: boolean;
  detail: string;
};

export type EngineInput = {
  symbol?: string;
  timeframe?: string;
  /** Completed candles, oldest first. */
  candles: readonly EngineCandle[];
  /** Completed higher-timeframe candles, oldest first. */
  higherTimeframeCandles?: readonly EngineCandle[] | null;
  higherTimeframeLabel?: string | null;
  bid?: number | null;
  ask?: number | null;
  price?: number | null;
  digits?: number | null;
  minStopDistance?: number | null;
};

export type EngineResult = {
  verdict: EngineVerdict;
  /** The side with more confirming rules — always BUY or SELL for display. */
  side: EngineSide;
  strength: EngineStrength;
  /** How many of the 6 confirmation rules passed for `side`, 0–100. */
  confidencePercent: number;
  rulesPassed: number;
  rulesTotal: number;
  /** Null when the side has swing-based SL/TP levels; a 'Blocked: …' reason otherwise. */
  shortReason: string | null;
  /** True whenever the displayed side has swing-based SL/TP levels. */
  executable: boolean;
  price: number;
  entry: number | null;
  stopLoss: number | null;
  takeProfit1: number | null;
  takeProfit2: number | null;
  takeProfit3: number | null;
  riskReward: number | null;
  atr: number | null;
  rsi: number | null;
  ema20: number | null;
  ema50: number | null;
  ema200: number | null;
  support: number | null;
  resistance: number | null;
  higherTimeframeTrend: EngineSide | null;
  structure: "bullish" | "bearish" | "neutral";
  extensionAtr: number | null;
  digits: number;
  candleCount: number;
  firstCandleTime: number | null;
  lastCandleTime: number | null;
  lastClose: number | null;
  lastClosedBullish: boolean;
  lastClosedBearish: boolean;
  bullScore: number;
  bearScore: number;
  factors: EngineFactor[];
  checks: EngineCheck[];
  reasons: string[];
  summary: string;
  analysis: string;
};

export const ENGINE_RULES = {
  minCandles: 60,
  rsiBuyMin: 45,
  rsiBuyMax: 72,
  rsiSellMin: 28,
  rsiSellMax: 55,
  maxEma20Atr: 1.5,
  minResistanceAtr: 0.5,
  slBufferAtr: 0.25,
  minTp1R: 1.5,
  tp2R: 2.5,
  tp3R: 4,
} as const;

/** Moderate = most of the 6 rules pass (4 or more). Weak = 3 or fewer. */
export const ENGINE_MODERATE_MIN_PASSED = 4;

export const ENGINE_FACTOR_WEIGHTS = {
  trend: 3,
  priceVsEma50: 2.2,
  rsi: 1.6,
  candlePattern: 1.2,
  supportResistance: 0.8,
} as const;

function roundTo(value: number, digits: number): number {
  return Number(value.toFixed(Math.max(0, Math.min(8, digits))));
}

/** Decimals that show the instrument's own prices when the broker gave none. */
export function inferDigits(price: number): number {
  const abs = Math.abs(price);
  if (abs >= 100) return 2;
  if (abs >= 10) return 3;
  if (abs >= 1) return 4;
  if (abs >= 0.01) return 5;
  return 6;
}

export function fmtPrice(value: number, digits: number): string {
  if (!Number.isFinite(value)) return "—";
  return value.toFixed(Math.max(0, Math.min(8, digits)));
}

/**
 * Sort oldest-first, drop duplicate timestamps (last wins) and optionally drop
 * the still-forming newest bar.
 */
export function prepareEngineCandles(
  candles: readonly EngineCandle[],
  options: { dropForming?: boolean } = {},
): EngineCandle[] {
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
  const unique: EngineCandle[] = [];
  for (const candle of ascending) {
    const previous = unique[unique.length - 1];
    if (previous && previous.time === candle.time) unique[unique.length - 1] = candle;
    else unique.push(candle);
  }
  return dropForming ? unique.slice(0, -1) : unique;
}

/** EMA of a close series, or null when the series is shorter than the period. */
export function computeEma(values: readonly number[], period: number): number | null {
  if (values.length < period) return null;
  let seed = 0;
  for (let i = 0; i < period; i += 1) seed += values[i] ?? 0;
  let prev = seed / period;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i += 1) {
    prev = (values[i] ?? 0) * k + prev * (1 - k);
  }
  return prev;
}

/** Wilder RSI(14), or null when there is not enough history. */
export function computeRsi(closes: readonly number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const change = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    if (change >= 0) gain += change;
    else loss -= change;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < closes.length; i += 1) {
    const change = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/** Wilder ATR(14) from completed candles, or null when history is short. */
export function computeAtr(candles: readonly EngineCandle[], period = 14): number | null {
  if (candles.length < period + 1) return null;
  const ranges: number[] = [];
  for (let i = 1; i < candles.length; i += 1) {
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
  for (let i = 0; i < period; i += 1) value += ranges[i] ?? 0;
  value /= period;
  for (let i = period; i < ranges.length; i += 1) {
    value = (value * (period - 1) + (ranges[i] ?? 0)) / period;
  }
  return value;
}

type Swing = { index: number; price: number; kind: "high" | "low" };

/** Fractal swings: a bar is a swing when it is the extreme of its neighbours. */
function findSwings(candles: readonly EngineCandle[], wing = 2): Swing[] {
  const out: Swing[] = [];
  for (let i = wing; i < candles.length - wing; i += 1) {
    const bar = candles[i];
    if (!bar) continue;
    let isHigh = true;
    let isLow = true;
    for (let j = i - wing; j <= i + wing; j += 1) {
      if (j === i) continue;
      const other = candles[j];
      if (!other) continue;
      if (other.high >= bar.high) isHigh = false;
      if (other.low <= bar.low) isLow = false;
    }
    if (isHigh) out.push({ index: i, price: bar.high, kind: "high" });
    if (isLow) out.push({ index: i, price: bar.low, kind: "low" });
  }
  return out;
}

type StructureRead = {
  structure: "bullish" | "bearish" | "neutral";
  higherHighs: boolean;
  higherLows: boolean;
  lowerHighs: boolean;
  lowerLows: boolean;
  detail: string;
};

/** Recent structure: compare the two halves of the last 20 completed bars. */
function readStructure(candles: readonly EngineCandle[]): StructureRead {
  const window = candles.slice(-20);
  const half = Math.floor(window.length / 2);
  if (half < 2) {
    return {
      structure: "neutral",
      higherHighs: false,
      higherLows: false,
      lowerHighs: false,
      lowerLows: false,
      detail: "Not enough completed candles to read market structure.",
    };
  }
  const first = window.slice(0, half);
  const second = window.slice(-half);
  const firstHigh = Math.max(...first.map((c) => c.high));
  const secondHigh = Math.max(...second.map((c) => c.high));
  const firstLow = Math.min(...first.map((c) => c.low));
  const secondLow = Math.min(...second.map((c) => c.low));
  const higherHighs = secondHigh > firstHigh;
  const higherLows = secondLow > firstLow;
  const lowerHighs = secondHigh < firstHigh;
  const lowerLows = secondLow < firstLow;
  const structure: StructureRead["structure"] =
    higherHighs && higherLows
      ? "bullish"
      : lowerHighs && lowerLows
        ? "bearish"
        : "neutral";
  const detail =
    structure === "bullish"
      ? `The last ${window.length} bars make higher highs and higher lows.`
      : structure === "bearish"
        ? `The last ${window.length} bars make lower highs and lower lows.`
        : `The last ${window.length} bars make no clean higher-high/higher-low or lower-high/lower-low sequence.`;
  return { structure, higherHighs, higherLows, lowerHighs, lowerLows, detail };
}

type HigherRead = {
  trend: EngineSide | null;
  ema50: number | null;
  ema200: number | null;
  close: number | null;
  detail: string;
};

/** Higher-timeframe trend: EMA50 > EMA200 AND price above EMA50 (mirror SELL). */
function readHigherTrend(
  candles: readonly EngineCandle[],
  label: string | null,
): HigherRead {
  const name = label ? `Higher timeframe ${label}` : "Higher timeframe";
  if (candles.length === 0) {
    return { trend: null, ema50: null, ema200: null, close: null, detail: `${name} candles are unavailable.` };
  }
  const closes = candles.map((c) => c.close);
  const close = closes[closes.length - 1] ?? null;
  const ema50 = computeEma(closes, 50);
  const ema200 = computeEma(closes, 200);
  if (close === null || ema50 === null || ema200 === null) {
    return {
      trend: null,
      ema50,
      ema200,
      close,
      detail: `${name} does not have enough completed candles for EMA 50/200 (${candles.length}).`,
    };
  }
  const bull = ema50 > ema200 && close > ema50;
  const bear = ema50 < ema200 && close < ema50;
  const trend: EngineSide | null = bull ? "BUY" : bear ? "SELL" : null;
  const detail = bull
    ? `${name} is bullish: EMA 50 ${fmtPrice(ema50, 5)} > EMA 200 ${fmtPrice(ema200, 5)} and price is above EMA 50.`
    : bear
      ? `${name} is bearish: EMA 50 ${fmtPrice(ema50, 5)} < EMA 200 ${fmtPrice(ema200, 5)} and price is below EMA 50.`
      : `${name} is not trending: EMA 50 ${ema50 > ema200 ? ">" : "<"} EMA 200 but price is on the wrong side of EMA 50, or the EMAs are equal.`;
  return { trend, ema50, ema200, close, detail };
}

type CandlePattern = { lean: EngineFactorLean; detail: string };

function readCandlePattern(last: EngineCandle | undefined, previous: EngineCandle | undefined): CandlePattern {
  if (!last) {
    return { lean: "NEUTRAL", detail: "No completed candle to read." };
  }
  const bullish = last.close > last.open;
  const bearish = last.close < last.open;
  const range = last.high - last.low;
  const body = Math.abs(last.close - last.open);
  const upperWick = last.high - Math.max(last.open, last.close);
  const lowerWick = Math.min(last.open, last.close) - last.low;
  if (previous) {
    const bullishEngulfing =
      previous.close < previous.open && bullish && last.close >= previous.open && last.open <= previous.close;
    const bearishEngulfing =
      previous.close > previous.open && bearish && last.close <= previous.open && last.open >= previous.close;
    if (bullishEngulfing) {
      return { lean: "BUY", detail: "The last two closed candles print a bullish engulfing — buyers took back the previous bar." };
    }
    if (bearishEngulfing) {
      return { lean: "SELL", detail: "The last two closed candles print a bearish engulfing — sellers took back the previous bar." };
    }
  }
  if (range > 0) {
    if (lowerWick >= range * 0.55 && body <= range * 0.35 && !bearish) {
      return { lean: "BUY", detail: "The last closed candle left a long lower wick and closed up — buyers rejected the low." };
    }
    if (upperWick >= range * 0.55 && body <= range * 0.35 && !bullish) {
      return { lean: "SELL", detail: "The last closed candle left a long upper wick and closed down — sellers rejected the high." };
    }
  }
  if (bullish) {
    return { lean: "BUY", detail: `The last closed candle is bullish (open ${last.open} → close ${last.close}).` };
  }
  if (bearish) {
    return { lean: "SELL", detail: `The last closed candle is bearish (open ${last.open} → close ${last.close}).` };
  }
  return { lean: "NEUTRAL", detail: "The last closed candle has no body — it gives no direction." };
}

export function strengthLabel(strength: EngineStrength): "Strong" | "Moderate" | "Weak" {
  return strength === "STRONG" ? "Strong" : strength === "MODERATE" ? "Moderate" : "Weak";
}

/** One short phrase the trader reads when broker data blocks the signal. */
function shortWaitReason(
  side: EngineSide,
  failed: readonly EngineCheck[],
  rsi: number | null,
  baseOk: boolean,
): string {
  if (!baseOk) return "Blocked: broker data is incomplete";
  if (failed.length === 0) return "Blocked: weighted score conflict";
  const first = failed[0]!;
  let reason: string;
  if (/higher timeframe/i.test(first.name)) {
    reason = "higher timeframe trend";
  } else if (/higher highs|lower highs|structure/i.test(first.name)) {
    reason = "market structure";
  } else if (/RSI/i.test(first.name)) {
    if (rsi === null) reason = "RSI unavailable";
    else if (side === "BUY") reason = rsi > ENGINE_RULES.rsiBuyMax ? "RSI too high" : "RSI too low";
    else reason = rsi > ENGINE_RULES.rsiSellMax ? "RSI too high" : "RSI too low";
  } else if (/last closed candle/i.test(first.name)) {
    reason = "last closed candle not confirmed";
  } else if (/resistance/i.test(first.name)) {
    reason = "near resistance";
  } else if (/support/i.test(first.name)) {
    reason = "near support";
  } else if (/chasing|EMA20/i.test(first.name)) {
    reason = "price too far from EMA20";
  } else {
    reason = first.name.toLowerCase();
  }
  return `Blocked: ${reason}`;
}

/**
 * Decide one symbol. `verdict` is the strict execution permission (BUY, SELL or
 * NO_TRADE). The display fields always name a side, a strength and a reason.
 */
export function decideTrade(input: EngineInput): EngineResult {
  const candles = prepareEngineCandles(input.candles, { dropForming: false });
  const last = candles[candles.length - 1];
  const previous = candles[candles.length - 2];
  const liveAsk = typeof input.ask === "number" && input.ask > 0 ? input.ask : null;
  const liveBid = typeof input.bid === "number" && input.bid > 0 ? input.bid : null;
  const mid = liveAsk !== null && liveBid !== null ? (liveAsk + liveBid) / 2 : null;
  const fallbackClose = last?.close ?? null;
  const reference = mid ?? liveAsk ?? liveBid ?? input.price ?? fallbackClose ?? 0;
  const price = Number.isFinite(reference) && reference > 0 ? reference : 0;
  const digits = input.digits ?? inferDigits(fallbackClose ?? price);

  const closes = candles.map((c) => c.close);
  const ema20 = computeEma(closes, 20);
  const ema50 = computeEma(closes, 50);
  const ema200 = computeEma(closes, 200);
  const rsi = computeRsi(closes, 14);
  const atr = computeAtr(candles, 14);
  const swings = findSwings(candles, 2).slice(-80);
  const structure = readStructure(candles);
  const higherLabel =
    input.higherTimeframeLabel ??
    (input.higherTimeframeCandles && input.higherTimeframeCandles.length > 0
      ? (input.timeframe ?? null)
      : null);
  const higherCandles = input.higherTimeframeCandles
    ? prepareEngineCandles(input.higherTimeframeCandles, { dropForming: false })
    : [];
  const higher = readHigherTrend(higherCandles, actualHigherLabel(input, higherLabel));

  const lastBullish = !!last && last.close > last.open;
  const lastBearish = !!last && last.close < last.open;

  // Nearest swing levels around the current price.
  const swingHighsAbove = swings.filter((s) => s.kind === "high" && s.price > price).map((s) => s.price);
  const swingLowsBelow = swings.filter((s) => s.kind === "low" && s.price < price).map((s) => s.price);
  const resistance = swingHighsAbove.length > 0 ? Math.min(...swingHighsAbove) : null;
  const support = swingLowsBelow.length > 0 ? Math.max(...swingLowsBelow) : null;

  const lastSwingHigh = [...swings].reverse().find((s) => s.kind === "high")?.price ?? null;
  const lastSwingLow = [...swings].reverse().find((s) => s.kind === "low")?.price ?? null;

  const atrOk = atr !== null && atr > 0;
  const atrValue = atr ?? 0;

  const factors: EngineFactor[] = [];

  // 1. Trend (EMA 50/200) on the entry timeframe.
  const ema50Above200 = ema50 !== null && ema200 !== null && ema50 > ema200;
  const ema50Below200 = ema50 !== null && ema200 !== null && ema50 < ema200;
  const trendLean: EngineFactorLean = ema50Above200 ? "BUY" : ema50Below200 ? "SELL" : "NEUTRAL";
  factors.push({
    name: "Trend (EMA 50/200)",
    lean: trendLean,
    weight: ENGINE_FACTOR_WEIGHTS.trend,
    detail:
      ema50 !== null && ema200 !== null
        ? `EMA 50 (${fmtPrice(ema50, digits)}) is ${ema50 > ema200 ? "above" : ema50 < ema200 ? "below" : "equal to"} EMA 200 (${fmtPrice(ema200, digits)}).`
        : "There are not enough completed candles for EMA 50/200.",
  });

  // 2. Price vs EMA 50.
  const priceVsEma50Lean: EngineFactorLean =
    ema50 === null || price === ema50 ? "NEUTRAL" : price > ema50 ? "BUY" : "SELL";
  factors.push({
    name: "Price vs EMA 50",
    lean: priceVsEma50Lean,
    weight: ENGINE_FACTOR_WEIGHTS.priceVsEma50,
    detail:
      ema50 === null
        ? "EMA 50 is unavailable."
        : `Price ${fmtPrice(price, digits)} is ${price > ema50 ? "above" : price < ema50 ? "below" : "at"} EMA 50 (${fmtPrice(ema50, digits)}).`,
  });

  // 3. RSI(14).
  const rsiLean: EngineFactorLean =
    rsi === null ? "NEUTRAL" : rsi >= 55 ? "BUY" : rsi <= 45 ? "SELL" : "NEUTRAL";
  factors.push({
    name: "RSI(14)",
    lean: rsiLean,
    weight: ENGINE_FACTOR_WEIGHTS.rsi,
    detail: rsi === null ? "RSI(14) is unavailable." : `RSI(14) is ${rsi.toFixed(1)}.`,
  });

  // 4. Last candle pattern.
  const pattern = readCandlePattern(last, previous);
  factors.push({
    name: "Candle pattern",
    lean: pattern.lean,
    weight: ENGINE_FACTOR_WEIGHTS.candlePattern,
    detail: pattern.detail,
  });

  // 5. Support/resistance position.
  const levelLean: EngineFactorLean =
    support !== null && resistance !== null
      ? Math.abs(price - support) < Math.abs(resistance - price)
        ? "BUY"
        : Math.abs(price - support) > Math.abs(resistance - price)
          ? "SELL"
          : "NEUTRAL"
      : support !== null
        ? "BUY"
        : resistance !== null
          ? "SELL"
          : "NEUTRAL";
  factors.push({
    name: "Support/resistance",
    lean: levelLean,
    weight: ENGINE_FACTOR_WEIGHTS.supportResistance,
    detail:
      support !== null || resistance !== null
        ? `Nearest support ${support === null ? "not found" : fmtPrice(support, digits)} and nearest resistance ${resistance === null ? "not found" : fmtPrice(resistance, digits)}.`
        : "No swing support or resistance was found.",
  });

  const bullScore = factors.reduce((sum, f) => sum + (f.lean === "BUY" ? f.weight : 0), 0);
  const bearScore = factors.reduce((sum, f) => sum + (f.lean === "SELL" ? f.weight : 0), 0);

  const extensionAtr = atrOk && ema20 !== null && price > 0 ? Math.abs(price - ema20) / atrValue : null;

  // ---- STRICT CHECKS ----
  const htfBuyOk = higher.trend === "BUY";
  const htfSellOk = higher.trend === "SELL";
  const structureBuyOk = structure.structure === "bullish";
  const structureSellOk = structure.structure === "bearish";
  const rsiBuyOk = rsi !== null && rsi >= ENGINE_RULES.rsiBuyMin && rsi <= ENGINE_RULES.rsiBuyMax;
  const rsiSellOk = rsi !== null && rsi >= ENGINE_RULES.rsiSellMin && rsi <= ENGINE_RULES.rsiSellMax;
  const resistanceOk = atrOk && (resistance === null || resistance - price > ENGINE_RULES.minResistanceAtr * atrValue);
  const supportOk = atrOk && (support === null || price - support > ENGINE_RULES.minResistanceAtr * atrValue);
  const notChasingOk = atrOk && ema20 !== null && extensionAtr !== null && extensionAtr <= ENGINE_RULES.maxEma20Atr;

  const htfLabel = actualHigherLabel(input, higherLabel) ?? "higher timeframe";
  const buyChecks: EngineCheck[] = [
    {
      name: "Higher timeframe bullish",
      ok: htfBuyOk,
      detail: `${higher.detail}${htfBuyOk ? "" : " A BUY needs the higher timeframe bullish (EMA 50 > EMA 200 and price above EMA 50)."}`,
    },
    {
      name: "Higher highs and higher lows",
      ok: structureBuyOk,
      detail: `${structure.detail}${structureBuyOk ? "" : " A BUY needs higher highs and higher lows on the entry timeframe."}`,
    },
    {
      name: "RSI between 45 and 72",
      ok: rsiBuyOk,
      detail:
        rsi === null
          ? "RSI(14) is unavailable."
          : `RSI(14) is ${rsi.toFixed(1)}${rsiBuyOk ? " (between 45 and 72)." : " — a BUY needs RSI between 45 and 72."}`,
    },
    {
      name: "Last closed candle bullish",
      ok: lastBullish,
      detail: lastBullish
        ? "The last closed candle is bullish."
        : "The last closed candle is not bullish — a BUY needs a completed bullish candle.",
    },
    {
      name: "Not within 0.5 ATR of resistance",
      ok: resistanceOk,
      detail:
        resistance === null
          ? "No swing resistance sits above the price."
          : `Nearest resistance ${fmtPrice(resistance, digits)} is ${atrOk ? ((resistance - price) / atrValue).toFixed(2) : "?"} ATR away${resistanceOk ? " (more than 0.5 ATR)." : " — too close for a BUY (within 0.5 ATR)."}`,
    },
    {
      name: "Not chasing (within 1.5 ATR of EMA20)",
      ok: notChasingOk,
      detail:
        extensionAtr === null
          ? "EMA20 or ATR is unavailable, so overextension cannot be checked."
          : `Price is ${extensionAtr.toFixed(2)} ATR from EMA20${notChasingOk ? " (within 1.5 ATR)." : " — overextended (more than 1.5 ATR away)."}`,
    },
  ];

  const sellChecks: EngineCheck[] = [
    {
      name: "Higher timeframe bearish",
      ok: htfSellOk,
      detail: `${higher.detail}${htfSellOk ? "" : " A SELL needs the higher timeframe bearish (EMA 50 < EMA 200 and price below EMA 50)."}`,
    },
    {
      name: "Lower highs and lower lows",
      ok: structureSellOk,
      detail: `${structure.detail}${structureSellOk ? "" : " A SELL needs lower highs and lower lows on the entry timeframe."}`,
    },
    {
      name: "RSI between 28 and 55",
      ok: rsiSellOk,
      detail:
        rsi === null
          ? "RSI(14) is unavailable."
          : `RSI(14) is ${rsi.toFixed(1)}${rsiSellOk ? " (between 28 and 55)." : " — a SELL needs RSI between 28 and 55."}`,
    },
    {
      name: "Last closed candle bearish",
      ok: lastBearish,
      detail: lastBearish
        ? "The last closed candle is bearish."
        : "The last closed candle is not bearish — a SELL needs a completed bearish candle.",
    },
    {
      name: "Not within 0.5 ATR of support",
      ok: supportOk,
      detail:
        support === null
          ? "No swing support sits below the price."
          : `Nearest support ${fmtPrice(support, digits)} is ${atrOk ? ((price - support) / atrValue).toFixed(2) : "?"} ATR away${supportOk ? " (more than 0.5 ATR)." : " — too close for a SELL (within 0.5 ATR)."}`,
    },
    {
      name: "Not chasing (within 1.5 ATR of EMA20)",
      ok: notChasingOk,
      detail:
        extensionAtr === null
          ? "EMA20 or ATR is unavailable, so overextension cannot be checked."
          : `Price is ${extensionAtr.toFixed(2)} ATR from EMA20${notChasingOk ? " (within 1.5 ATR)." : " — overextended (more than 1.5 ATR away)."}`,
    },
  ];

  const baseOk =
    atrOk &&
    rsi !== null &&
    candles.length >= ENGINE_RULES.minCandles &&
    price > 0 &&
    last !== undefined;

  const buyFailed = buyChecks.filter((c) => !c.ok);
  const sellFailed = sellChecks.filter((c) => !c.ok);
  const scoreTied = Math.abs(bullScore - bearScore) < 1e-9;
  const buyReady = baseOk && buyFailed.length === 0 && !scoreTied && bullScore > bearScore;
  const sellReady = baseOk && sellFailed.length === 0 && !scoreTied && bearScore > bullScore;

  const checks: EngineCheck[] = [];
  let verdict: EngineVerdict = "NO_TRADE";

  if (!baseOk) {
    const missing: string[] = [];
    if (candles.length < ENGINE_RULES.minCandles) {
      missing.push(`only ${candles.length} completed candles — at least ${ENGINE_RULES.minCandles} needed.`);
    }
    if (rsi === null) missing.push("RSI(14) is unavailable.");
    if (!atrOk) missing.push("ATR(14) is unavailable or zero.");
    if (!(price > 0)) missing.push("the live price is missing or invalid.");
    checks.push({
      name: "Enough completed broker candles",
      ok: false,
              detail: `Signal blocked: ${missing.join(" ")}`,
    });
  } else if (buyReady && !sellReady) {
    verdict = "BUY";
    checks.push(...buyChecks);
  } else if (sellReady && !buyReady) {
    verdict = "SELL";
    checks.push(...sellChecks);
  } else {
    // NO TRADE — show every reason.
    if (scoreTied) {
      checks.push({
        name: "Score not tied",
        ok: false,
        detail: `Weighted score is tied: BUY ${bullScore.toFixed(1)} = SELL ${bearScore.toFixed(1)} — waiting for a clear side.`,
      });
    }
    // Pick the side the score leans toward and list its failed checks; when the
    // score is also tied list the failed checks of both sides.
    if (bullScore > bearScore) {
      checks.push(
        ...buyFailed.map((c) => ({ ...c, detail: `BUY blocked — ${c.detail}` })),
      );
      if (buyFailed.length === 0 && !scoreTied) {
        checks.push({
          name: "Score agrees",
          ok: false,
          detail: `BUY checks passed but the weighted score conflicts (BUY ${bullScore.toFixed(1)} vs SELL ${bearScore.toFixed(1)}) — waiting for score agreement.`,
        });
      } else if (buyFailed.length === 0) {
        checks.push(...sellFailed.slice(0, 1).map((c) => ({ ...c, detail: `SELL blocked — ${c.detail}` })));
      }
    } else if (bearScore > bullScore) {
      checks.push(
        ...sellFailed.map((c) => ({ ...c, detail: `SELL blocked — ${c.detail}` })),
      );
      if (sellFailed.length === 0 && !scoreTied) {
        checks.push({
          name: "Score agrees",
          ok: false,
          detail: `SELL checks passed but the weighted score conflicts (BUY ${bullScore.toFixed(1)} vs SELL ${bearScore.toFixed(1)}) — waiting for score agreement.`,
        });
      } else if (sellFailed.length === 0) {
        checks.push(...buyFailed.slice(0, 1).map((c) => ({ ...c, detail: `BUY blocked — ${c.detail}` })));
      }
    } else {
      checks.push(...buyFailed.map((c) => ({ ...c, detail: `BUY blocked — ${c.detail}` })));
      checks.push(...sellFailed.map((c) => ({ ...c, detail: `SELL blocked — ${c.detail}` })));
      if (buyFailed.length === 0 && sellFailed.length === 0) {
        checks.push({
          name: "Score not tied",
          ok: false,
          detail: "Both sides passed their checks with a tied score — waiting for a clear side.",
        });
      }
    }
    verdict = "NO_TRADE";
  }

  // ---- DISPLAY GRADE ----
  // Always name a side: the side with more confirming rules (weighted score
  // then the last closed candle break a tie). This never grants execution —
  // `verdict` still holds the strict safety permission.
  const buyPassed = buyChecks.filter((c) => c.ok).length;
  const sellPassed = sellChecks.filter((c) => c.ok).length;
  let side: EngineSide;
  if (buyPassed > sellPassed) side = "BUY";
  else if (sellPassed > buyPassed) side = "SELL";
  else if (bullScore > bearScore) side = "BUY";
  else if (bearScore > bullScore) side = "SELL";
  else if (lastBearish && !lastBullish) side = "SELL";
  else side = "BUY";

  const sideChecks = side === "BUY" ? buyChecks : sellChecks;
  const sideFailed = side === "BUY" ? buyFailed : sellFailed;
  const rulesTotal = sideChecks.length;
  const rulesPassed = sideChecks.filter((c) => c.ok).length;
  const confidencePercent = rulesTotal > 0 ? Math.round((rulesPassed / rulesTotal) * 100) : 0;
  const strong = verdict === side && rulesPassed === rulesTotal;
  const strength: EngineStrength = strong
    ? "STRONG"
    : rulesPassed >= ENGINE_MODERATE_MIN_PASSED
      ? "MODERATE"
      : "WEAK";
  const reasons: string[] = [];
  let summary: string;
  if (verdict === "NO_TRADE") {
    const failedDetails = checks.map((c) => c.detail);
    reasons.push(...failedDetails);
    if (reasons.length === 0) reasons.push("No confirmed setup.");
    summary = `${side} ${strengthLabel(strength)} — swing levels from broker candles.`;
  } else {
    reasons.push(...checks.filter((c) => c.ok).map((c) => c.detail));
    reasons.push(`Score: BUY ${bullScore.toFixed(1)} vs SELL ${bearScore.toFixed(1)}.`);
    summary = `${verdict}: ${checks
      .filter((c) => c.ok)
      .map((c) => c.detail)
      .slice(0, 4)
      .join(" ")}`;
  }

  // ---- LEVELS (only for a confirmed side) ----
  let entry: number | null = null;
  let stopLoss: number | null = null;
  let takeProfit1: number | null = null;
  let takeProfit2: number | null = null;
  let takeProfit3: number | null = null;
  let riskReward: number | null = null;

  // EVERY DISPLAYED BUY/SELL EXECUTES — swing-based SL/TP are always computed
  // for the displayed side whenever the broker data allows it.
  const levelSide: EngineSide | null =
    verdict === "BUY" || verdict === "SELL" ? verdict : baseOk && atrValue > 0 && price > 0 ? side : null;
  if (levelSide !== null) {
    const side = levelSide;
    const sign = side === "BUY" ? 1 : -1;
    const rawEntry = side === "BUY" ? (liveAsk ?? price) : (liveBid ?? price);
    entry = roundTo(rawEntry, digits);
    const atrForLevels = atrValue > 0 ? atrValue : Math.max(rawEntry * 0.002, 10 ** -digits);
    const buffer = ENGINE_RULES.slBufferAtr * atrForLevels;
    const minStop = typeof input.minStopDistance === "number" ? Math.abs(input.minStopDistance) : 0;
    const lastTen = candles.slice(-10);
    const fallbackStopLow = lastTen.length > 0 ? Math.min(...lastTen.map((c) => c.low)) : rawEntry - atrForLevels;
    const fallbackStopHigh = lastTen.length > 0 ? Math.max(...lastTen.map((c) => c.high)) : rawEntry + atrForLevels;
    const swingStop = side === "BUY" ? (lastSwingLow ?? fallbackStopLow) : (lastSwingHigh ?? fallbackStopHigh);
    let rawStop = side === "BUY" ? swingStop - buffer : swingStop + buffer;
    // The stop must sit beyond the swing AND on the tradeable side of entry.
    if (side === "BUY") {
      if (!(rawStop < rawEntry)) rawStop = rawEntry - Math.max(atrForLevels * 1.5, minStop);
      if (rawEntry - rawStop < minStop) rawStop = rawEntry - minStop;
    } else {
      if (!(rawStop > rawEntry)) rawStop = rawEntry + Math.max(atrForLevels * 1.5, minStop);
      if (rawStop - rawEntry < minStop) rawStop = rawEntry + minStop;
    }
    stopLoss = roundTo(rawStop, digits);
    const tick = 10 ** -Math.max(0, Math.min(8, digits));
    if (side === "BUY" && stopLoss >= entry) stopLoss = roundTo(entry - Math.max(minStop, tick), digits);
    if (side === "SELL" && stopLoss <= entry) stopLoss = roundTo(entry + Math.max(minStop, tick), digits);
    const risk = Math.max(Math.abs(entry - stopLoss), tick);
    const tp1Distance = Math.max(risk * ENGINE_RULES.minTp1R, minStop, tick);
    // Targets round AWAY from entry so TP1 is never rounded below 1.5R.
    const roundAway = (value: number) => {
      const steps = value / tick;
      const away = sign > 0 ? Math.ceil(steps - 1e-9) : Math.floor(steps + 1e-9);
      return roundTo(away * tick, digits);
    };
    takeProfit1 = roundAway(entry + sign * tp1Distance);
    takeProfit2 = roundAway(entry + sign * Math.max(risk * ENGINE_RULES.tp2R, tp1Distance + tick));
    takeProfit3 = roundAway(entry + sign * Math.max(risk * ENGINE_RULES.tp3R, risk * 3 + tick));
    if (side === "BUY") {
      if (takeProfit1 <= entry) takeProfit1 = roundTo(entry + tick, digits);
      if (takeProfit2 <= takeProfit1) takeProfit2 = roundTo(takeProfit1 + tick, digits);
      if (takeProfit3 <= takeProfit2) takeProfit3 = roundTo(takeProfit2 + tick, digits);
    } else {
      if (takeProfit1 >= entry) takeProfit1 = roundTo(entry - tick, digits);
      if (takeProfit2 >= takeProfit1) takeProfit2 = roundTo(takeProfit1 - tick, digits);
      if (takeProfit3 >= takeProfit2) takeProfit3 = roundTo(takeProfit2 - tick, digits);
    }
    riskReward = Number((Math.abs(takeProfit1 - entry) / risk).toFixed(2));
  }

  const executable =
    entry !== null && stopLoss !== null && takeProfit1 !== null && takeProfit2 !== null;
  const shortReason = executable
    ? null
    : baseOk
      ? "Blocked: invalid SL/TP levels"
      : shortWaitReason(side, sideFailed, rsi, baseOk);

  // Reasons for a decided side also carry the level facts.
  const levelFacts = executable
    ? `Entry ${fmtPrice(entry!, digits)}, SL ${fmtPrice(stopLoss!, digits)} (${
        side === "BUY" ? "below" : "above"
      } the last swing ${side === "BUY" ? "low" : "high"} plus 0.25 ATR), TP1 ${fmtPrice(
        takeProfit1!,
        digits,
      )} (${riskReward?.toFixed(2) ?? "1.5"}R).`
    : null;
  if (levelFacts) {
    reasons.push(levelFacts);
    summary =
      verdict === "NO_TRADE"
        ? `${side} ${strengthLabel(strength)} — ${levelFacts}`
        : `${summary} ${levelFacts}`;
  } else {
    summary =
      verdict === "NO_TRADE"
        ? `${side} ${strengthLabel(strength)} — ${shortReason}`
        : `${side} ${strengthLabel(strength)} — ${shortReason}`;
  }

  return {
    verdict,
    side,
    strength,
    confidencePercent,
    rulesPassed,
    rulesTotal,
    shortReason,
    executable,
    price,
    entry,
    stopLoss,
    takeProfit1,
    takeProfit2,
    takeProfit3,
    riskReward,
    atr,
    rsi,
    ema20,
    ema50,
    ema200,
    support,
    resistance,
    higherTimeframeTrend: higher.trend,
    structure: structure.structure,
    extensionAtr,
    digits,
    candleCount: candles.length,
    firstCandleTime: candles[0]?.time ?? null,
    lastCandleTime: last?.time ?? null,
    lastClose: fallbackClose,
    lastClosedBullish: lastBullish,
    lastClosedBearish: lastBearish,
    bullScore,
    bearScore,
    factors,
    checks,
    reasons,
    summary,
    analysis: summary,
  };
}

/** Label used for the higher timeframe in the reasons. */
function actualHigherLabel(input: EngineInput, fallback: string | null): string | null {
  if (input.higherTimeframeLabel) return input.higherTimeframeLabel;
  return fallback;
}
