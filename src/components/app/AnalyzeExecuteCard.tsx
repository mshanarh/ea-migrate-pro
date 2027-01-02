import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { hasNativeBridge, callNative } from "@/lib/native-bridge";
import {
  executeAnalysedSignal,
  readActiveTimeframe,
  readMtCredentials,
  resolveNewsDirection,
  resolveTradeDirection,
  saveActiveTimeframe,
  SUPPORTED_TIMEFRAMES,
  type TradeTimeframe,
} from "@/lib/auto-trade";
import { getAppState } from "@/lib/app-store";
import { peekPendingSignal } from "@/lib/pending-signal";
import { beginAnalyzeRequest } from "@/lib/bridge-priority";
import type { FundamentalsOrderResult } from "@/lib/mt5-bridge.server";
import { lotForStrength, tradesForStrength } from "@/lib/strength-sizing";
import { BOT_MESSAGES, accountLabel, emitBotLog } from "@/lib/bot-terminal";

/**
 * ANALYZE → EXECUTE, one card, used by BOTH entry points:
 *   • the Quotes (symbols list) detail view — tap a symbol, press Analyze;
 *   • the Fundamentals event detail — tap an event, press Analyze.
 *
 * The rules this card enforces:
 *  1. The direction is TAKEN FROM THE ANALYSIS ONLY. It is displayed, never
 *     edited — there is no side toggle to flip.
 *  2. The analysis comes from live broker candles through the bridge
 *     (last completed M15 bars, the same engine the auto-trader uses). Nothing
 *     on this card is hardcoded: no sample symbol, no example price.
 *     It runs IN THE BROWSER, like the bot's own analysis: the deployed app is
 *     a static client site, so the MT5 password saved on this device (see
 *     readMtCredentials) is what signs the candle call. It used to run in a
 *     TanStack server function, which this deployment does not serve — the
 *     request came back as the SPA shell and Analyze could never answer.
 *  3. Execution is BLOCKED, with the exact reason shown, when the analysis is
 *     stale, missing, or produced no tradeable direction.
 *  4. A fill is only reported as CONFIRMED when MT5 answered with a ticket and
 *     a price. A refusal is shown in red with the broker's own error text.
 */

export type AnalyzedSignal = {
  symbol: string;
  direction: "BUY" | "SELL";
  entry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  livePrice: number;
  analysedAt: number;
  reason: string;
  /** Where the SIDE came from — the event's day, or the live candles. */
  sideSource?: "event" | "candles";
  /** One line naming that source, in the trader's words. */
  sideNote?: string;
  /** A non-blocking disagreement (live candles vs the event side). */
  warning?: string;
  /** The chart timeframe this analysis was read on (1m…1d). */
  timeframe?: string;
  /** Strong / Moderate / Weak — only Strong auto-executes. */
  strength?: "STRONG" | "MODERATE" | "WEAK";
  /** Short waiting reason shown for Moderate/Weak signals. */
  shortReason?: string | null;
  /** False when the signal must wait for confirmation before execution. */
  executable?: boolean;
};

/** The analysis is only executable for this long after it was produced. */
export const ANALYSIS_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * THE BOT NAME THIS DEVICE WOULD PLACE A TRADE UNDER.
 *
 * A trade started from a symbol page is the same trade the bot would send, so
 * it must carry the same MT5 comment: the ACTIVE ROBOT'S NAME. Only
 * Fundamentals is allowed to say otherwise, because an economic-release order
 * is a different thing and the trader asked for it to be recognisable.
 *
 * Falls back to the app's own name when no robot is active — never to an empty
 * comment, which some brokers reject outright.
 */
function activeRobotName(): string {
  const state = getAppState();
  const active = state.robots.find((robot) => robot.id === state.activeRobotId);
  return (active?.name ?? "").trim() || "EA Migrate";
}

export function formatPrice(value: number | null | undefined, digits?: number | null): string {
  if (value == null || !Number.isFinite(value) || value === 0) return "—";
  if (typeof digits === "number" && digits >= 0 && digits <= 8) return value.toFixed(digits);
  const abs = Math.abs(value);
  if (abs >= 1000) return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (abs >= 1) return value.toFixed(2);
  if (abs >= 0.01) return value.toFixed(4);
  return value.toFixed(6);
}

export function formatLot(value: number | string | null | undefined): string {
  const num = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
  if (!Number.isFinite(num) || num <= 0) return "0.01";
  // Brokers quote 0.01 style lots; trim a trailing zero-heavy float.
  return String(Number(num.toFixed(4)));
}

/** True when this analysis is still fresh enough to execute. */
export function isSignalFresh(signal: AnalyzedSignal | null, now = Date.now()): boolean {
  if (!signal) return false;
  return now - signal.analysedAt <= ANALYSIS_MAX_AGE_MS;
}

/**
 * How stale an analysis is, in words, for the block message.
 */
export function stalenessText(signal: AnalyzedSignal, now = Date.now()): string {
  const ageMs = Math.max(0, now - signal.analysedAt);
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return `${Math.round(ageMs / 1000)}s old`;
  return `${minutes}m old`;
}

export type AnalyzeExecuteCardProps = {
  /** Signed-in email — the server reads the MT5 record for this user. */
  userId: string | null;
  /** The symbol to analyse. Empty renders a "pick a symbol" state. */
  symbol: string | null;
  /** Pre-filled from the bot's configured defaults. */
  defaultLot: string;
  defaultTrades: string;
  /** Optional heading override (e.g. the event's own label). */
  contextLabel?: string | undefined;
  /** Selected event, shown as context only unless `forcedSide` is set. */
  eventLabel?: string | undefined;
  /**
   * THE SIDE THE EVENT FIXED. When present the candles only price the trade:
   * entry, stop and targets. They never change (or veto) the side.
   */
  forcedSide?: "BUY" | "SELL" | null | undefined;
  /**
   * THE MT5 ORDER COMMENT FOR THIS ENTRY POINT.
   *
   * Fundamentals passes "Ea migrate news" — a news-event order is identifiable
   * as such in the broker's history, by the trader's own request. Everywhere
   * else it is left out and the order carries the ACTIVE ROBOT'S NAME, exactly
   * like a trade the bot placed itself (see `activeRobotName`). One card, two
   * entry points, two honest comments: the account's history never claims a
   * news trade was a bot trade, or the other way round.
   */
  orderComment?: string | undefined;
  /** Called once per finished batch, with MT5's confirmed fills. */
  onResult?: ((result: FundamentalsOrderResult, signal: AnalyzedSignal) => void) | undefined;
};

export function AnalyzeExecuteCard({
  userId,
  symbol,
  defaultLot,
  defaultTrades,
  contextLabel,
  eventLabel,
  forcedSide,
  orderComment,
  onResult,
}: AnalyzeExecuteCardProps) {
  const [signal, setSignal] = useState<AnalyzedSignal | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [lot, setLot] = useState(defaultLot);
  const [trades, setTrades] = useState(defaultTrades);
  const [executing, setExecuting] = useState(false);
  const [result, setResult] = useState<FundamentalsOrderResult | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  // THE CHART THIS CARD ANALYSES — the device's active timeframe, changeable
  // here and remembered for every other screen.
  const [timeframe, setTimeframe] = useState<TradeTimeframe>(() => readActiveTimeframe());
  const chooseTimeframe = (next: TradeTimeframe) => {
    setSignal(null);
    setAnalyzeError(null);
    setResult(null);
    setFormError(null);
    setTimeframe(saveActiveTimeframe(next));
  };

  /** No MT5 account on this device — the one thing that stops both steps. */
  const NO_ACCOUNT_MESSAGE =
    "No MT5 account is saved on this device — add your login, password and server on the MetaTrader page first.";

  // A new symbol or event context is a new analysis. Never carry a signal over
  // because its direction and levels belong to the symbol's own market read.
  useEffect(() => {
    setSignal(null);
    setAnalyzeError(null);
    setResult(null);
    setFormError(null);
    setLot(defaultLot);
    setTrades(defaultTrades);
  }, [symbol, defaultLot, defaultTrades, eventLabel]);

  /**
   * Publish the analysed signal to the NATIVE floating card when the app runs
   * inside the Android wrapper, so the trader can read it (and tap Execute)
   * while MetaTrader is in front. A wrapper without the feature simply returns
   * false and the in-app card stays the single source of truth.
   *
   * THE RUNNING BOT'S HELD SIGNAL OWNS THE FLOATING CARD. While one is waiting
   * for the trader (see pending-signal.ts), this card must not push its own
   * analysis over it — there is only one floating card, and the signal the
   * trader is on their way to read is the one that belongs there.
   */
  useEffect(() => {
    if (!hasNativeBridge()) return;
    if (peekPendingSignal()) return;
    if (signal) {
      callNative("showTradeAnalysis", JSON.stringify(signal));
    } else {
      callNative("hideTradeAnalysis");
    }
  }, [signal]);

  const runAnalysis = useCallback(async () => {
    setAnalyzeError(null);
    setResult(null);
    setFormError(null);
    if (!userId) {
      setAnalyzeError("Sign in again to analyze");
      return;
    }
    if (!symbol) {
      setAnalyzeError("Pick a symbol to analyze first");
      return;
    }
    // THE DEVICE'S OWN SAVED ACCOUNT. The password never leaves the phone —
    // the same credentials the bot's live executions use.
    const credentials = readMtCredentials(getAppState().mt);
    if (!credentials) {
      setSignal(null);
      setAnalyzeError(NO_ACCOUNT_MESSAGE);
      return;
    }
    setAnalyzing(true);
    // Background polls pause while this request runs, so the price/candle
    // calls are not queued behind /positions/list or /scalper/status.
    emitBotLog("info", BOT_MESSAGES.accountChecking());
    const startedAt = Date.now();
    const releaseAnalyze = beginAnalyzeRequest();
    try {
      emitBotLog("info", BOT_MESSAGES.readingCandles({ symbol, timeframe }));
      // THE EVENT SIDE IS THE SIDE. When this card was given one, only the
      // levels come from the candles; the direction is never re-read.
      const analysis = forcedSide
        ? await resolveNewsDirection(symbol, forcedSide, { credentials, timeframe })
        : await resolveTradeDirection(symbol, {
            credentials,
            requireExecutionReady: true,
            rejectProxyData: true,
            timeframe,
          });
      const display = analysis.signal ?? null;
      const direction = analysis.direction;
      const executableSide = direction.type === "BUY" || direction.type === "SELL";
      if (!executableSide && !display) {
        setSignal(null);
        setAnalyzeError(analysis.reason);
        return;
      }
      const side: "BUY" | "SELL" =
        display?.side ?? (direction.type === "SELL" ? "SELL" : "BUY");
      const isExecutable = executableSide && display?.executable !== false;
      const strength =
        display?.strength ?? (isExecutable ? "STRONG" : executableSide ? "MODERATE" : "WEAK");
      const shortReason = isExecutable
        ? null
        : `Blocked: ${(display?.shortReason ?? analysis.reason).replace(/^(?:Waiting for confirmation|Blocked):\s*/i, "")}`;
      const analysedSymbol = analysis.symbol || symbol;
      const sideNote = forcedSide
        ? `Direction from the event; entry, stop and targets from the live ${analysedSymbol} ${timeframe} candles.`
        : `Direction from the live ${analysedSymbol} candles.`;
      const levels = executableSide
        ? direction
        : ({ entry: 0, sl: 0, tp: 0 } as { entry: number; sl: number; tp: number; tp1?: number; tp2?: number });

      emitBotLog("ok", BOT_MESSAGES.accountConnected(accountLabel(getAppState().mt)));
      emitBotLog("ok", BOT_MESSAGES.analysisDone({ symbol: analysedSymbol, ms: Date.now() - startedAt }));
      if (isExecutable) {
        emitBotLog("ok", BOT_MESSAGES.signal({ symbol: analysedSymbol, side, strength }));
      } else {
        emitBotLog(
          "warn",
          BOT_MESSAGES.noSignal({ symbol: analysedSymbol, reason: shortReason ?? "no confirmed setup" }),
        );
      }
      setSignal({
        symbol: analysedSymbol,
        direction: side,
        entry: levels.entry,
        stopLoss: levels.sl,
        takeProfit1: levels.tp1 ?? levels.tp,
        takeProfit2: levels.tp2 ?? levels.tp,
        livePrice: levels.entry,
        analysedAt: analysis.timestamp,
        reason: `${sideNote} ${isExecutable ? analysis.reason : shortReason ?? analysis.reason}`,
        sideSource: forcedSide ? "event" : "candles",
        sideNote,
        timeframe,
        strength,
        shortReason,
        executable: isExecutable,
        ...(analysis.candleWarning ? { warning: analysis.candleWarning } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Analysis failed";
      setSignal(null);
      setAnalyzeError(message);
      emitBotLog("error", BOT_MESSAGES.failure({ symbol, reason: message }));
    } finally {
      releaseAnalyze();
      setAnalyzing(false);
    }
  }, [symbol, userId, timeframe, forcedSide]);

  /**
   * EXECUTE FROM THE FLOATING NATIVE CARD.
   *
   * The Android card floats over MetaTrader and cannot run this app's trading
   * code, so its Execute button dispatches `eamp:native-execute` into the page
   * (see MainActivity). The tap lands here and runs the SAME function the
   * in-app button runs — same direction, same levels, same risk checks, same
   * MT5 confirmation. Nothing about the order changes because of where the
   * button was drawn.
   */
  const executeRef = useRef<() => Promise<void> | void>(() => {});

  const lotValue = Number.parseFloat(lot);
  const tradesValue = Number.parseInt(trades, 10);
  const totalVolume =
    Number.isFinite(lotValue) && lotValue > 0 && Number.isFinite(tradesValue) && tradesValue > 0
      ? Number((lotValue * tradesValue).toFixed(4))
      : 0;

  /** Why execution is blocked right now, or null when it may proceed. */
  const blockedReason = useCallback((): string | null => {
    if (!signal) return "No analyzed signal yet — press Analyze first";
    if (signal.executable === false) {
      return signal.shortReason ?? "Blocked: no executable SL/TP levels";
    }
    if (!isSignalFresh(signal)) {
      return `The analysis is ${stalenessText(signal)} — press Analyze again for fresh levels before executing`;
    }
    if (!Number.isFinite(lotValue) || lotValue <= 0) return "Lot size must be greater than 0";
    if (!Number.isInteger(tradesValue) || tradesValue <= 0) {
      return "Number of trades must be a whole number above 0";
    }
    if (!userId) return "Sign in again to execute";
    return null;
  }, [signal, lotValue, tradesValue, userId]);

  const execute = async () => {
    setFormError(null);
    setResult(null);
    const blocked = blockedReason();
    if (blocked) {
      setFormError(blocked);
      return;
    }
    if (!signal || !userId) return;
    const credentials = readMtCredentials(getAppState().mt);
    if (!credentials) {
      setFormError(NO_ACCOUNT_MESSAGE);
      return;
    }
    setExecuting(true);
    try {
      const orderLot = signal.strength ? lotForStrength(lotValue, signal.strength) : lotValue;
      const orderTrades = signal.strength
        ? tradesForStrength(tradesValue, signal.strength)
        : tradesValue;
      const reply = await executeAnalysedSignal({
        credentials,
        symbol: signal.symbol,
        // The analysed side is the only side that can be sent.
        direction: signal.direction,
        analysisEntry: signal.entry,
        lotSize: orderLot,
        trades: orderTrades,
        stopLoss: signal.stopLoss,
        takeProfit: signal.takeProfit1,
        // Fundamentals: "Ea migrate news". Everywhere else: the robot's name,
        // exactly as a bot-placed order carries it.
        comment: (orderComment ?? "").trim() || activeRobotName(),
      });
      setResult(reply);
      if (!reply.ok && reply.orders.length === 0) {
        emitBotLog("error", BOT_MESSAGES.failure({ symbol: signal.symbol, reason: reply.message }));
      }
      if (!reply.ok) setFormError(reply.message);
      onResult?.(reply, signal);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Order failed");
    } finally {
      setExecuting(false);
    }
  };

  useEffect(() => {
    executeRef.current = execute;
  });

  useEffect(() => {
    const handler = () => {
      // A held BOT signal owns the floating card and its Execute tap — the tap
      // belongs to the trading loop, not to this page's analysis.
      if (peekPendingSignal()) return;
      void executeRef.current();
    };
    window.addEventListener("eamp:native-execute", handler);
    return () => window.removeEventListener("eamp:native-execute", handler);
  }, []);

  const isBuy = signal?.direction === "BUY";
  const directionColor = isBuy ? "#4ade80" : "#f87171";
  const executeBlocked = blockedReason();
  const strengthClass =
    signal?.strength === "STRONG"
      ? "border-primary/40 text-primary"
      : signal?.strength === "MODERATE"
        ? "border-accent-foreground/40 text-accent-foreground"
        : "border-destructive/40 text-destructive";
  const strengthText =
    signal?.strength === "STRONG" ? "Strong" : signal?.strength === "MODERATE" ? "Moderate" : "Weak";

  const body = (
    <>
      {/* ── Status dot · direction · symbol ─────────────────────────────── */}
      <div className="flex items-center gap-2">
        <span
          className="inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-[11px] font-black tracking-wide"
          style={{
            borderColor: signal ? `${directionColor}66` : "rgba(255,255,255,0.14)",
            backgroundColor: signal ? `${directionColor}22` : "rgba(255,255,255,0.05)",
            color: signal ? directionColor : "rgba(255,255,255,0.5)",
          }}
        >
          <span
            className="size-1.5 rounded-full"
            style={{ backgroundColor: signal ? directionColor : "rgba(255,255,255,0.35)" }}
            aria-hidden
          />
          {signal ? `${signal.direction} · ${signal.symbol}` : "NO SIGNAL"}
        </span>
                <span className="flex-1" />
        <span className="text-[10px] font-bold uppercase tracking-[0.16em] text-white/30">
          {forcedSide ? "event side · candle levels" : `live ${timeframe} candles`}
        </span>
      </div>

      {/* ── TIMEFRAME — the chart this analysis reads. */}
      <div
        role="group"
        aria-label="Analysis timeframe"
        className="mt-2 grid grid-cols-7 gap-1 rounded-xl border border-white/10 bg-white/[0.04] p-1"
      >
        {SUPPORTED_TIMEFRAMES.map((option) => {
          const active = option === timeframe;
          return (
            <button
              key={option}
              type="button"
              onClick={() => chooseTimeframe(option)}
              aria-pressed={active}
              className="rounded-lg py-1 text-[10px] font-black uppercase tracking-wide transition-colors active:scale-[0.97]"
              style={
                active
                  ? { backgroundColor: "rgba(255,255,255,0.92)", color: "#0a0a0a" }
                  : { color: "rgba(255,255,255,0.5)" }
              }
            >
              {option}
            </button>
          );
        })}
      </div>

      {/* ── AI TRADE ANALYSIS card ─────────────────────────────────────── */}
      {analyzing && (
        <div className="mt-3 flex items-center gap-2 rounded-[16px] border border-white/10 bg-black/40 px-3 py-3 text-[12px] text-white/60">
          <Loader2 className="size-4 animate-spin" /> Reading live broker candles…
        </div>
      )}

      {!analyzing && signal && (
        <div className="mt-3 overflow-hidden rounded-[18px] border border-white/10 bg-black/45">
          <p className="border-b border-white/10 px-3 py-1.5 text-[10px] font-black uppercase tracking-[0.18em] text-white/45">
            AI trade analysis
          </p>
          <div className="px-3 py-3">
            <p className="text-[20px] font-black leading-tight" style={{ color: directionColor }}>
              {signal.symbol} {signal.direction}{" "}
              <span className={`ml-1 rounded-full border px-1.5 py-0.5 align-middle text-[9px] font-black tracking-[0.1em] ${strengthClass}`}>
                {strengthText}
              </span>
            </p>
            {signal.executable === false && (
              <p className="mt-1 text-[11px] font-bold text-muted-foreground">
                {signal.shortReason ?? "Blocked: no executable SL/TP levels"}
              </p>
            )}
            <p className="mt-1 text-[13px] font-bold tabular-nums text-white/90">
              Entry {formatPrice(signal.entry)} · SL {formatPrice(signal.stopLoss)} · TP1{" "}
              {formatPrice(signal.takeProfit1)} · TP2 {formatPrice(signal.takeProfit2)}
            </p>
            <p className="mt-1 text-[11px] text-white/40">
              live {signal.timeframe ?? timeframe} candles · connected terminal
            </p>
            <p className="mt-2 text-[11px] leading-snug text-white/45">{signal.reason}</p>
            {signal.warning && (
              <p className="mt-2 rounded-lg border border-amber-400/25 bg-amber-400/10 px-2 py-1.5 text-[11px] text-amber-200">
                {signal.warning}
              </p>
            )}
            {!isSignalFresh(signal) && (
              <p className="mt-2 text-[11px] font-bold text-amber-300">
                INVALID — the analysis is {stalenessText(signal)}. Analyze again before executing.
              </p>
            )}
          </div>
        </div>
      )}

      {/* WHICH EVENT DAY THIS CARD BELONGS TO — the read the side came from. */}
      {eventLabel && (
        <p className="mt-2 text-[10px] font-bold uppercase tracking-[0.16em] text-white/35">
          Event day · {eventLabel}
          {forcedSide
            ? ` · direction from the event · levels from ${symbol ?? "selected market"} candles`
            : ` · direction from ${symbol ?? "selected market"} candles`}
        </p>
      )}

      {analyzeError && (
        <p className="mt-3 rounded-[14px] border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">
          {analyzeError}
        </p>
      )}

      {!signal && !analyzing && !analyzeError && (
        <p className="mt-3 text-[12px] text-white/45">
          {symbol
            ? `Analyze ${symbol} to read the last completed ${timeframe} candles from your broker.`
            : "Pick a symbol to analyze."}
        </p>
      )}

      {/* ── Analyze ────────────────────────────────────────────────────── */}
      <button
        type="button"
        onClick={() => void runAnalysis()}
        disabled={analyzing || !symbol}
        className="mt-3 flex h-11 w-full items-center justify-center rounded-full border border-white/15 bg-white/5 text-[13px] font-black tracking-wide text-white disabled:opacity-40"
      >
        {analyzing ? <Loader2 className="size-4 animate-spin" /> : signal ? "Re-analyze" : `Analyze ${symbol ?? ""}`}
      </button>

      {/* ── Lot / trades / side — only once there is something to send ──── */}
      {signal && (
        <>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <label className="block">
              <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-white/40">Lot size</span>
              <input
                type="number"
                inputMode="decimal"
                step="0.01"
                min="0.01"
                value={lot}
                onChange={(event) => setLot(event.target.value)}
                className="mt-1 w-full rounded-xl border border-white/10 bg-white/[0.06] px-3 py-2 text-[14px] font-bold tabular-nums text-white outline-none focus:border-white/30"
              />
            </label>
            <label className="block">
              <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-white/40">
                Number of trades
              </span>
              <input
                type="number"
                inputMode="numeric"
                step="1"
                min="1"
                value={trades}
                onChange={(event) => setTrades(event.target.value)}
                className="mt-1 w-full rounded-xl border border-white/10 bg-white/[0.06] px-3 py-2 text-[14px] font-bold tabular-nums text-white outline-none focus:border-white/30"
              />
            </label>
          </div>

          <div className="mt-2 flex items-center justify-between rounded-xl bg-white/[0.05] px-3 py-2">
            <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-white/40">Total volume</span>
            <span className="text-[14px] font-black tabular-nums text-white/90">{totalVolume.toFixed(2)}</span>
          </div>

          <div className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-white/[0.05] px-3 py-2">
            <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-white/40">Direction</span>
            <span className="text-right text-[12px] font-black" style={{ color: directionColor }}>
              {forcedSide
                ? `${signal.direction} — the event side, not editable`
                : `${signal.direction} — from the live ${signal.symbol} candles, not editable`}
            </span>
          </div>

          {signal.sideNote && (
            <p className="mt-2 text-[11px] leading-snug text-white/45">{signal.sideNote}</p>
          )}

          <button
            type="button"
            onClick={() => void execute()}
            disabled={executing || executeBlocked !== null}
            className="mt-3 flex h-12 w-full items-center justify-center rounded-full bg-white text-[13px] font-black tracking-wide text-black disabled:opacity-40"
          >
            {executing ? <Loader2 className="size-5 animate-spin" /> : `EXECUTE ${signal.direction} ${signal.symbol}`}
          </button>

          {executeBlocked && (
            <p className="mt-2 text-[11px] text-amber-300">Blocked: {executeBlocked}</p>
          )}
        </>
      )}

      {formError && <p className="mt-2 text-[12px] text-rose-300">{formError}</p>}

      {/* ── MT5 confirmation, per trade ────────────────────────────────── */}
      {result && result.orders.length > 0 && (
        <div className="mt-3 space-y-1.5">
          <p className="text-[10px] font-black uppercase tracking-[0.18em] text-white/45">
            {result.brokerSymbol ? `MT5 · ${result.brokerSymbol}` : "MT5"}
            {result.livePrice != null ? ` · live ${formatPrice(result.livePrice)}` : ""}
            {result.freeMargin != null ? ` · free margin ${result.freeMargin.toFixed(2)}` : ""}
          </p>
          {result.orders.map((order) => {
            const confirmed = order.status === "executed";
            const side = signal?.direction ?? "—";
            return (
              <div
                key={order.index}
                className="rounded-[14px] border px-3 py-2"
                style={{
                  borderColor: confirmed ? "rgba(74,222,128,0.35)" : "rgba(248,113,113,0.35)",
                  backgroundColor: confirmed ? "rgba(74,222,128,0.10)" : "rgba(248,113,113,0.10)",
                }}
              >
                <p
                  className="text-[12px] font-black"
                  style={{ color: confirmed ? "#4ade80" : "#f87171" }}
                >
                  {confirmed
                    ? `Trade ${order.index} CONFIRMED · ${side} ${formatLot(lot)} ${result.brokerSymbol ?? signal?.symbol ?? ""} @ ${formatPrice(order.entry)}`
                    : `Trade ${order.index} REJECTED · ${order.error ?? "MT5 did not confirm the fill"}`}
                </p>
              </div>
            );
          })}
          <p className="text-[11px] text-white/45">{result.message}</p>
        </div>
      )}
    </>
  );

  return (
    <div className="rounded-[20px] border border-white/12 bg-[#111] p-4 shadow-xl">
      <p className="text-[13px] font-extrabold uppercase tracking-[0.2em] text-white/70">
        {contextLabel ?? "Analyze"}
      </p>
      {body}
    </div>
  );
}

export default AnalyzeExecuteCard;
