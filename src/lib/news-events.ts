/**
 * NEWS EVENTS — the release read, and the side it fixes for every pair.
 *
 * THE DIRECTION COMES FROM THE EVENT, NOT FROM LIVE CANDLES.
 *
 * A release prints Actual vs Forecast for its OWN currency:
 *
 *   Actual better than Forecast → that currency is STRONG.
 *   Actual worse  than Forecast → that currency is WEAK.
 *
 * ("Better" is inverted for releases where a HIGHER number is worse —
 * Unemployment Claims and Crude Oil Inventories. See `invert` below.)
 *
 * That currency read then maps mechanically onto EVERY instrument the event
 * moves, by the instrument's legs (see event-symbols.ts):
 *
 *   currency is the BASE  (USDJPY on a USD release)  → same side
 *   currency is the QUOTE (EURUSD, XAUUSD, BTCUSD…)  → opposite side
 *
 * BEFORE the Actual prints, the same mechanical read runs on Forecast vs
 * Previous: a higher forecast is "strong" for the currency, a lower one
 * "weak" (same inversion for the inverted releases). That is phase
 * "expected". AFTER the Actual prints, Actual vs Forecast is phase
 * "confirmed". Both phases fix a side for every pair, and the confirmed side
 * may differ from the expected one — the screens flag that as a flip.
 *
 * Candles are used further down the page ONLY for entry, stop and targets —
 * never to choose the side.
 */
import type { CalendarEvent } from "./news.server";
import { legsOf } from "./event-symbols";

export type TradeSide = "BUY" | "SELL";
export type EventStrength = "strong" | "weak";
/** "expected" = Forecast vs Previous (before release); "confirmed" = Actual vs Forecast. */
export type ReleasePhase = "expected" | "confirmed";

/** The small badge text for each phase. */
export const PHASE_BADGE: Record<ReleasePhase, string> = {
  expected: "EXPECTED · before release",
  confirmed: "CONFIRMED · Actual vs Forecast",
};

export type NewsEventDef = {
  id: string;
  /** The FULL name shown everywhere — never "NFP", never "CPI". */
  label: string;
  /** Currency the release moves. */
  currency: string;
  /** Calendar titles that belong to this event (case-insensitive fragments). */
  match: string[];
  /** Titles carrying any of these are a DIFFERENT release — never this event. */
  exclude?: string[];
  /**
   * True when a HIGHER actual is WORSE for the currency (jobless claims,
   * crude oil stocks). The strength read flips for these.
   */
  invert?: boolean;
};

export const NEWS_EVENTS: NewsEventDef[] = [
  {
    id: "nfp",
    label: "Non-Farm Payrolls",
    currency: "USD",
    match: [
      "non-farm employment change",
      "non farm employment change",
      "nonfarm employment change",
      "non farm payrolls",
      "non-farm payrolls",
      "nonfarm payrolls",
    ],
    exclude: ["adp"],
  },
  {
    id: "cpi",
    label: "Consumer Price Index",
    currency: "USD",
    match: ["cpi", "cpi mom", "cpi yoy", "core cpi"],
  },
  {
    id: "fomc",
    label: "FOMC Interest Rate Decision",
    currency: "USD",
    match: ["fed interest rate decision", "federal funds rate"],
  },
  {
    id: "gdp",
    label: "Gross Domestic Product",
    currency: "USD",
    match: ["gdp growth rate qoq", "gdp growth rate q/q", "gdp growth rate"],
  },
  {
    id: "unemployment",
    label: "Unemployment Claims",
    currency: "USD",
    match: ["initial jobless claims", "jobless claims"],
    // MORE claims = a weaker labour market = a weaker USD.
    invert: true,
  },
  {
    id: "retail-sales",
    label: "Retail Sales",
    currency: "USD",
    match: ["retail sales mom", "retail sales"],
  },
  {
    id: "ppi",
    label: "Producer Price Index",
    currency: "USD",
    match: ["ppi mom", "ppi"],
  },
  { id: "ism-mfg", label: "ISM Manufacturing PMI", currency: "USD", match: ["ism manufacturing pmi"] },
  { id: "ism-services", label: "ISM Services PMI", currency: "USD", match: ["ism services pmi"] },
  {
    id: "consumer-confidence",
    label: "Consumer Confidence",
    currency: "USD",
    match: ["cb consumer confidence", "consumer confidence"],
  },
  {
    id: "crude-oil",
    label: "Crude Oil Inventories",
    currency: "USD",
    match: ["eia crude oil stocks change", "crude oil stocks change"],
    // MORE inventories = more supply = weaker oil. The release is read on the
    // energy leg, so a build is the bearish print.
    invert: true,
  },
  { id: "ecb", label: "ECB Interest Rate Decision", currency: "EUR", match: ["ecb interest rate decision"] },
  {
    id: "boe",
    label: "Bank of England Rate Decision",
    currency: "GBP",
    match: ["boe interest rate decision", "bank rate"],
  },
  { id: "fed-chair", label: "Fed Chair Speeches", currency: "USD", match: ["fed chair", "fomc member"] },
];

/** Parse a released value like "3.2%", "-0.4", "250K", "1.2M" into a number. */
export function toNumber(raw: string): number | null {
  const cleaned = raw.replace(/[%,$]/g, "").replace(/\s/g, "").trim();
  if (!cleaned || cleaned === "-") return null;
  const match = /^(-?\d*\.?\d+)([kmb])?$/i.exec(cleaned);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;
  const suffix = (match[2] ?? "").toLowerCase();
  const factor = suffix === "k" ? 1e3 : suffix === "m" ? 1e6 : suffix === "b" ? 1e9 : 1;
  return base * factor;
}

export function formatValue(value: string): string {
  return value.trim() || "—";
}

/** Release date and time in the app's own timezone. */
export function releaseTime(event: CalendarEvent): string {
  const date = new Date(event.date);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-GB", {
    timeZone: "Africa/Johannesburg",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** The SAST calendar day of a moment, e.g. "2026-12-04". */
export function sastDayKey(date: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Johannesburg",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function matchScore(title: string, fragments: string[]): number {
  const lower = title.toLowerCase();
  let best = 0;
  for (const fragment of fragments) {
    const needle = fragment.toLowerCase();
    const score = lower === needle ? 3 : lower.startsWith(needle) ? 2 : lower.includes(needle) ? 1 : 0;
    if (score > best) best = score;
  }
  return best;
}

function isExcluded(title: string, fragments: string[] | undefined): boolean {
  if (!fragments || fragments.length === 0) return false;
  const lower = title.toLowerCase();
  return fragments.some((fragment) => lower.includes(fragment.toLowerCase()));
}

export type ResolvedRelease = {
  event: NewsEventDef;
  calendar: CalendarEvent;
  actual: string;
  forecast: string;
  previous: string;
  released: boolean;
  /** Which read fixed `strength`; null when there is no directional read. */
  phase: ReleasePhase | null;
  /** The read in the trader's words. */
  detail: string;
  releaseDate: string;
  /** "strong" / "weak" for the event's currency, in both phases, or null. */
  strength: EventStrength | null;
  /** The Forecast-vs-Previous read — kept after release to detect a flip. */
  expectedStrength: EventStrength | null;
};

/** The catalog entry a calendar title belongs to, if any. */
export function eventForEntry(entry: CalendarEvent): NewsEventDef | null {
  for (const event of NEWS_EVENTS) {
    if (
      event.currency === entry.currency &&
      !isExcluded(entry.title, event.exclude) &&
      matchScore(entry.title, event.match) > 0
    ) {
      return event;
    }
  }
  return null;
}

/**
 * The newest calendar entry for an event. A released row always wins over an
 * upcoming one, so the screen shows the last real number first.
 */
export function resolveRelease(event: NewsEventDef, calendar: CalendarEvent[]): ResolvedRelease | null {
  const matches = calendar
    .filter(
      (entry) =>
        entry.currency === event.currency &&
        !isExcluded(entry.title, event.exclude) &&
        matchScore(entry.title, event.match) > 0,
    )
    .map((entry) => ({ entry, score: matchScore(entry.title, event.match) }));
  if (matches.length === 0) return null;

  const byImportance = [...matches].sort((a, b) => {
    const releasedA = toNumber(a.entry.actual) !== null ? 1 : 0;
    const releasedB = toNumber(b.entry.actual) !== null ? 1 : 0;
    if (releasedA !== releasedB) return releasedB - releasedA;
    if (a.score !== b.score) return b.score - a.score;
    return new Date(b.entry.date).getTime() - new Date(a.entry.date).getTime();
  });
  const chosen = byImportance[0]!.entry;

  const actual = formatValue(chosen.actual);
  const forecast = formatValue(chosen.forecast);
  const previous = formatValue(chosen.previous);
  const actualNumber = toNumber(chosen.actual);
  const forecastNumber = toNumber(chosen.forecast);
  const previousNumber = toNumber(chosen.previous);
  const isReleased = actualNumber !== null;

  // THE EXPECTED READ: Forecast vs Previous, flipped for inverted releases.
  // Kept even after the Actual prints, so a flip can be detected.
  let expectedStrength: EventStrength | null = null;
  if (forecastNumber !== null && previousNumber !== null && forecastNumber !== previousNumber) {
    const forecastHigher = forecastNumber > previousNumber;
    expectedStrength = (event.invert ? !forecastHigher : forecastHigher) ? "strong" : "weak";
  }

  let detail = "No expected edge (Forecast = Previous)";
  let strength: EventStrength | null = null;
  let phase: ReleasePhase | null = null;
  if (isReleased) {
    phase = "confirmed";
    if (forecastNumber !== null) {
      const delta = actualNumber - forecastNumber;
      if (delta === 0) {
        detail = "Actual matched forecast — no directional edge";
      } else {
        // A HIGHER print is better for the currency unless this release is
        // inverted (more jobless claims, more crude stocks).
        const better = event.invert ? delta < 0 : delta > 0;
        strength = better ? "strong" : "weak";
        detail = `Actual ${delta > 0 ? "above" : "below"} forecast by ${Math.abs(delta).toLocaleString(
          "en-US",
          { maximumFractionDigits: 4 },
        )} — ${event.currency} ${strength}`;
      }
    } else {
      detail = "Forecast is missing — no directional read";
    }
  } else if (expectedStrength) {
    phase = "expected";
    strength = expectedStrength;
    detail = `Expected: Forecast ${forecast} vs Previous ${previous} → ${event.currency} ${strength}`;
  }

  return {
    event,
    calendar: chosen,
    actual,
    forecast,
    previous,
    released: isReleased && strength !== null,
    phase,
    detail,
    releaseDate: releaseTime(chosen),
    strength,
    expectedStrength,
  };
}

/**
 * THE SIDE THE EVENT FIXES FOR ONE INSTRUMENT.
 *
 * Base leg = same side as the currency read; quote leg = the opposite side.
 * Null when the event's currency is not one of the instrument's legs.
 */
export function sideForSymbol(
  symbol: string,
  currency: string,
  strength: EventStrength,
): TradeSide | null {
  if (!strength) return null;
  const wanted = currency.trim().toUpperCase();
  const legs = legsOf(symbol.trim());
  if (!legs || !wanted) return null;
  const strongSide: TradeSide = "BUY";
  const weakSide: TradeSide = "SELL";
  const wantedStrong = strength === "strong" ? strongSide : weakSide;
  if (legs.base === wanted) return wantedStrong;
  if (legs.quote === wanted) return wantedStrong === "BUY" ? "SELL" : "BUY";
  return null;
}

/** "Actual 3.2% vs Forecast 2.8% → USD strong → EURUSD SELL". */
export function eventSideLine(
  release: ResolvedRelease,
  symbol?: string,
  side?: TradeSide | null,
): string {
  const currency = release.event.currency;
  const strength = release.strength;
  const head =
    release.phase === "expected"
      ? `Expected: Forecast ${release.forecast} vs Previous ${release.previous}`
      : `Actual ${release.actual} vs Forecast ${release.forecast}`;
  if (!strength) return release.detail;
  const tail = symbol && side ? ` → ${symbol} ${side}` : "";
  return `${head} → ${currency} ${strength}${tail}`;
}

/**
 * TRUE WHEN RELEASE FLIPPED THE PAIR'S SIDE.
 *
 * Only a confirmed read can flip: the expected side comes from Forecast vs
 * Previous, the confirmed side from Actual vs Forecast. Both must exist for
 * the same pair and point the opposite way.
 */
export function directionFlippedForSymbol(release: ResolvedRelease, symbol: string): boolean {
  if (release.phase !== "confirmed" || !release.strength || !release.expectedStrength) return false;
  const currency = release.event.currency;
  const expected = sideForSymbol(symbol, currency, release.expectedStrength);
  const confirmed = sideForSymbol(symbol, currency, release.strength);
  return expected !== null && confirmed !== null && expected !== confirmed;
}

/**
 * FULL EVENT NAMES for the Home pill. The calendar's own titles are the feed's
 * shorthand ("CPI m/m", "Non-Farm Employment Change"); the pill is required to
 * spell the release out, so the known shorthands are expanded here and any
 * other title is shown unchanged.
 */
const FULL_NAMES: Array<[RegExp, string]> = [
  [/non[- ]?farm employment change|non[- ]?farm payrolls/i, "Non-Farm Payrolls"],
  [/\bcore cpi\b/i, "Core Consumer Price Index"],
  [/\bcpi\b/i, "Consumer Price Index"],
  [/\bppi\b/i, "Producer Price Index"],
  [/\bgdp\b/i, "Gross Domestic Product"],
  [/federal funds rate|fed interest rate decision|\bfomc\b/i, "FOMC Interest Rate Decision"],
  [/initial jobless claims|jobless claims/i, "Unemployment Claims"],
  [/retail sales/i, "Retail Sales"],
  [/ism manufacturing pmi/i, "ISM Manufacturing PMI"],
  [/ism services pmi/i, "ISM Services PMI"],
  [/cb consumer confidence|consumer confidence/i, "Consumer Confidence"],
  [/eia crude oil stocks change|crude oil stocks change/i, "Crude Oil Inventories"],
  [/ecb interest rate decision/i, "ECB Interest Rate Decision"],
  [/boe interest rate decision|bank rate/i, "Bank of England Rate Decision"],
];

export function fullEventName(title: string): string {
  for (const [pattern, full] of FULL_NAMES) {
    if (pattern.test(title)) return full;
  }
  return title.replace(/\s+/g, " ").trim();
}

/** The flag for a currency, as text. */
const FLAGS: Record<string, string> = {
  USD: "🇺🇸",
  EUR: "🇪🇺",
  GBP: "🇬🇧",
  JPY: "🇯🇵",
  AUD: "🇦🇺",
  NZD: "🇳🇿",
  CAD: "🇨🇦",
  CHF: "🇨🇭",
  CNY: "🇨🇳",
  ZAR: "🇿🇦",
};

export function currencyFlag(currency: string): string {
  return FLAGS[currency.trim().toUpperCase()] ?? "🌐";
}
