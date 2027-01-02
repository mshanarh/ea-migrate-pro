import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ImagePlus,
  Loader2,
  Minus,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { FixedBottomNav } from "@/components/app/FixedBottomNav";
import { DraggableBotPopup } from "@/components/app/DraggableBotPopup";
import { useAppState } from "@/lib/app-store";
import { getAppState } from "@/lib/app-store";
import { peekAccessVerdict, requireVerifiedAccess, type AppAccessCheck } from "@/lib/payment-gate";
import {
  executeAnalysedSignal,
  fetchBrokerQuote,
  fetchBrokerSymbols,
  fetchLiveCandles,
  readMtCredentials,
  type BrokerSymbol,
} from "@/lib/auto-trade";
import { formatPrice } from "@/components/app/AnalyzeExecuteCard";
import {
  analyzeScannerChart,
  BRIDGE_TIMEFRAME,
  HIGHER_TIMEFRAME,
  MIN_SCANNER_CANDLES,
  SCANNER_TIMEFRAMES,
  type ScannerAnalysis,
  type ScannerTimeframe,
} from "@/lib/scanner-analysis";
import { disposeChartOcr, readChartImage } from "@/lib/chart-ocr";
import { beginAnalyzeRequest } from "@/lib/bridge-priority";
import { lotForStrength, tradesForStrength } from "@/lib/strength-sizing";
import { BOT_MESSAGES, accountLabel, emitBotLog } from "@/lib/bot-terminal";

/**
 * AI SCANNER — SELF-CONTAINED, BRIDGE-ONLY.
 *
 * No external AI service and no API key: the screenshot is read on this device
 * with tesseract.js, and every number on the result card comes from the MT5
 * bridge (symbol resolution, 200+ completed candles, live bid/ask) fed through
 * the rule-based analysis in `src/lib/scanner-analysis.ts`.
 *
 * A screenshot is optional. The symbol and timeframe are editable fields, so a
 * trader can pick a broker symbol and press Analyze with no image at all.
 */

export const Route = createFileRoute("/app/scanner")({
  ssr: false,
  beforeLoad: () => {
    const apply = (access: AppAccessCheck) => {
      if (access.action === "signin") throw redirect({ href: "/app/login" });
      if (access.action === "deactivate") throw redirect({ href: "/app/login?deactivated=1" });
      if (access.action === "pay") throw redirect({ href: "/app/login?pay=1" });
    };
    const email = getAppState().email;
    const cached = peekAccessVerdict(email);
    if (cached) {
      apply(cached);
      return;
    }
    return requireVerifiedAccess(email).then(apply);
  },
  head: () => ({
    meta: [
      { title: "AI Scanner — EA Migrate" },
      {
        name: "description",
        content: "Read your MT5 chart and scan broker symbols with on-device OCR and live bridge candles.",
      },
    ],
  }),
  component: AppScanner,
});

type HistoryEntry = {
  id: string;
  at: number;
  chart: string | null;
  thumb: string | null;
  result: ScannerAnalysis;
  executed: boolean;
  tickets: string[];
};

type BrokerContext = {
  symbol: string;
  bid: number;
  ask: number;
  digits: number;
  minDistance: number;
  volumeMin?: number;
  volumeMax?: number;
  volumeStep?: number;
};

type BestSetupEntry = {
  analysis: ScannerAnalysis;
  broker: BrokerContext;
};

const STRENGTH_ORDER: Record<ScannerAnalysis["strength"], number> = {
  STRONG: 0,
  MODERATE: 1,
  WEAK: 2,
};

/** Fallbacks only used when the bridge has not reported the broker's own lot limits. */
const FALLBACK_LOT_MIN = 0.01;
const FALLBACK_LOT_MAX = 100;
const FALLBACK_LOT_STEP = 0.01;
const MAX_TRADES = 20;

type OcrState =
  | { status: "idle" }
  | { status: "reading"; progress: number }
  | { status: "done"; symbol: string; timeframe: ScannerTimeframe | null }
  | { status: "failed"; message: string };

function historyKey(email: string): string {
  return `eamp.aiScanner.history.${email || "guest"}`;
}

function readHistory(email: string): HistoryEntry[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(historyKey(email)) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    // Drop old refused rows saved before the scanner always returned a side.
    return (parsed as HistoryEntry[]).filter(
      (entry) =>
        entry?.result && (entry.result.direction === "BUY" || entry.result.direction === "SELL"),
    );
  } catch {
    return [];
  }
}
function writeHistory(email: string, entries: HistoryEntry[]): void {
  try {
    // Thumbnails and charts are images; keep the list bounded.
    window.localStorage.setItem(historyKey(email), JSON.stringify(entries.slice(0, 20)));
  } catch {
    /* storage full — the new analysis is still on screen */
  }
}

/** Downscale a picked photo to a data URL the preview and history can hold. */
async function readImage(file: File, maxSide: number): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This device could not read the image.");
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return canvas.toDataURL("image/jpeg", 0.82);
}

/** The active robot's name is the order comment, exactly like a bot trade. */
function activeRobotName(): string {
  const state = getAppState();
  const active = state.robots.find((robot) => robot.id === state.activeRobotId);
  return (active?.name ?? "").trim() || "EA Migrate";
}

/** Strength label colours use the theme tokens, never hardcoded colours. */
const STRENGTH_CLASS: Record<ScannerAnalysis["strength"], string> = {
  STRONG: "border-primary/40 text-primary",
  MODERATE: "border-accent-foreground/40 text-accent-foreground",
  WEAK: "border-destructive/40 text-destructive",
};

const STRENGTH_LABEL: Record<ScannerAnalysis["strength"], string> = {
  STRONG: "Strong",
  MODERATE: "Moderate",
  WEAK: "Weak",
};

/** Candle timestamp as a readable SAST date/time, or a dash when missing. */
function formatCandleTime(time: number | null): string {
  if (time === null || !Number.isFinite(time)) return "—";
  return new Date(time * 1000).toLocaleString("en-GB", {
    timeZone: "Africa/Johannesburg",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function AppScanner() {
  const app = useAppState();
  const navigate = useNavigate();
  const email = app.email ?? "";
  const fileRef = useRef<HTMLInputElement>(null);
  const symbolsRequested = useRef(false);

  const [chart, setChart] = useState<string | null>(null);
  const [thumb, setThumb] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>(() => readHistory(email));
  const [ocr, setOcr] = useState<OcrState>({ status: "idle" });

  const [symbol, setSymbol] = useState("");
  const [timeframe, setTimeframe] = useState<ScannerTimeframe>("M15");
  const [symbols, setSymbols] = useState<BrokerSymbol[]>([]);
  const [symbolsState, setSymbolsState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [symbolsMessage, setSymbolsMessage] = useState<string | null>(null);
  const [symbolsOpen, setSymbolsOpen] = useState(false);

  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ScannerAnalysis | null>(null);
  const [resultId, setResultId] = useState<string | null>(null);
  const [broker, setBroker] = useState<BrokerContext | null>(null);

  // ── BEST SETUP VIEW ───────────────────────────────────────────────────
  const [view, setView] = useState<"scan" | "best">("scan");
  const [bestScanning, setBestScanning] = useState(false);
  const [bestError, setBestError] = useState<string | null>(null);
  const [bestProgress, setBestProgress] = useState({ done: 0, total: 0 });
  const [bestResults, setBestResults] = useState<BestSetupEntry[]>([]);
  const bestCancel = useRef(false);

  const [lot, setLot] = useState(() => app.settings.lotSize ?? "0.01");
  const [trades, setTrades] = useState("1");
  const [executing, setExecuting] = useState(false);
  const [execStage, setExecStage] = useState<string | null>(null);
  const [execResult, setExecResult] = useState<{ ok: boolean; message: string; tickets: string[] } | null>(null);

  useEffect(() => {
    setHistory(readHistory(email));
  }, [email]);

  useEffect(() => {
    return () => {
      void disposeChartOcr();
    };
  }, []);

  const credentials = () => readMtCredentials(getAppState().mt);

  const loadSymbols = async () => {
    if (symbolsRequested.current || symbolsState === "loading") return;
    const creds = credentials();
    if (!creds) {
      setSymbolsState("error");
      setSymbolsMessage("No MT5 account is saved on this device — add it on the MetaTrader page first.");
      return;
    }
    symbolsRequested.current = true;
    setSymbolsState("loading");
    setSymbolsMessage(null);
    const reply = await fetchBrokerSymbols(creds);
    if (reply.ok) {
      setSymbols(reply.symbols);
      setSymbolsState("ready");
      return;
    }
    symbolsRequested.current = false;
    setSymbolsState("error");
    setSymbolsMessage(reply.message);
  };

  const pick = async (file: File | null | undefined) => {
    if (!file) return;
    setError(null);
    setResult(null);
    setResultId(null);
    setExecResult(null);
    setExecStage(null);
    setBroker(null);
    try {
      const full = await readImage(file, 1400);
      const small = await readImage(file, 320);
      setChart(full);
      setThumb(small);
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : "Could not read that image.");
      return;
    }

    // On-device OCR: no upload, no key. A failure never blocks the scan — the
    // symbol and timeframe stay editable and Analyze still works.
    setOcr({ status: "reading", progress: 0 });
    try {
      const reading = await readChartImage(file, symbols.map((entry) => entry.name), (progress) => {
        setOcr({ status: "reading", progress });
      });
      if (reading.symbol) setSymbol(reading.symbol);
      if (reading.timeframe) setTimeframe(reading.timeframe);
      setOcr({ status: "done", symbol: reading.symbol, timeframe: reading.timeframe });
    } catch (ocrError) {
      setOcr({
        status: "failed",
        message: ocrError instanceof Error ? ocrError.message : "On-device OCR could not read the image.",
      });
    }
  };

  const analyze = async () => {
    const wanted = symbol.trim();
    if (!wanted) {
      setError("Choose or type a broker symbol first — a screenshot is optional.");
      return;
    }
    const creds = credentials();
    if (!creds) {
      setError("No MT5 account is saved on this device — add it on the MetaTrader page first.");
      return;
    }
    setAnalyzing(true);
    setError(null);
    setResult(null);
    setResultId(null);
    setExecResult(null);
    setExecStage(null);
    setBroker(null);
    // Background polls pause while this request runs, so the price/candle
    // calls are not queued behind /positions/list or /scalper/status.
    emitBotLog("info", BOT_MESSAGES.accountChecking());
    const startedAt = Date.now();
    const releaseAnalyze = beginAnalyzeRequest();
    try {
      const quote = await fetchBrokerQuote(creds, wanted);
      if ("failure" in quote) {
        if (quote.failure === "login") {
          throw new Error(quote.detail ?? "Login to your MT5 account failed.");
        }
        throw new Error(
          quote.failure === "unavailable"
            ? `Symbol not available on your broker: ${wanted}${quote.detail ? ` — ${quote.detail}` : ""}`
            : `Could not read a live price for ${wanted} — ${quote.detail ?? "the bridge did not answer"}`,
        );
      }
      // The quote resolved the broker's exact symbol (e.g. XAUUSD -> XAUUSDm).
      // The candles use that SAME resolved symbol, so bid/ask and candles can
      // never come from two different instruments.
      const resolvedSymbol = quote.quote.symbol;
      emitBotLog("ok", BOT_MESSAGES.accountConnected(accountLabel(getAppState().mt)));
      emitBotLog("info", BOT_MESSAGES.watchingSymbol({ symbol: resolvedSymbol }));
      emitBotLog("info", BOT_MESSAGES.readingCandles({ symbol: resolvedSymbol, timeframe }));
      // Fetch the tie-break timeframe (one step up) in parallel. A failure on
      // that extra series never blocks the scan; the tie then falls through to
      // the last 3 candles and nearest support/resistance.
      const higherTimeframe = HIGHER_TIMEFRAME[timeframe] ?? null;
      const [series, higherSeries] = await Promise.all([
        fetchLiveCandles(creds, resolvedSymbol, BRIDGE_TIMEFRAME[timeframe]),
        higherTimeframe
          ? fetchLiveCandles(creds, resolvedSymbol, BRIDGE_TIMEFRAME[higherTimeframe])
          : Promise.resolve(null),
      ]);
      if (!series.ok) {
        throw new Error(`Could not read ${timeframe} candles for ${resolvedSymbol} — ${series.message}`);
      }
      if (series.candles.length < MIN_SCANNER_CANDLES) {
        throw new Error(
          `Only ${series.candles.length} completed ${timeframe} candles came back for ${quote.quote.symbol} — at least ${MIN_SCANNER_CANDLES} are needed.`,
        );
      }

      const context: BrokerContext = {
        symbol: quote.quote.symbol,
        bid: quote.quote.bid,
        ask: quote.quote.ask,
        digits: quote.quote.digits,
        minDistance: quote.quote.minDistance,
        ...(quote.quote.volumeMin !== undefined ? { volumeMin: quote.quote.volumeMin } : {}),
        ...(quote.quote.volumeMax !== undefined ? { volumeMax: quote.quote.volumeMax } : {}),
        ...(quote.quote.volumeStep !== undefined ? { volumeStep: quote.quote.volumeStep } : {}),
      };
      const reading = analyzeScannerChart({
        symbol: resolvedSymbol,
        timeframe,
        // analyzeScannerChart sorts these oldest-first, drops duplicate
        // timestamps and drops the still-forming newest candle before it
        // computes EMA slope, structure, swing break or RSI.
        // fetchLiveCandles already sorted old→new, removed duplicates and
        // dropped the still-forming candle (on the resolved symbol and this
        // exact timeframe), so the analysis must not drop another bar.
        candlesAreCompleted: true,
        candles: series.candles.map((candle) => ({
          time: candle.time,
          open: candle.open,
          high: candle.high,
          low: candle.low,
          close: candle.close,
        })),
        ...(higherSeries?.ok
          ? {
              higherTimeframeCandles: higherSeries.candles.map((candle) => ({
                time: candle.time,
                open: candle.open,
                high: candle.high,
                low: candle.low,
                close: candle.close,
              })),
            }
          : {}),
        bid: context.bid,
        ask: context.ask,
        digits: context.digits,
        minStopDistance: context.minDistance,
      });

      setBroker(context);
      setSymbol(quote.quote.symbol);
      setResult(reading);
      emitBotLog("ok", BOT_MESSAGES.analysisDone({ symbol: reading.symbol, ms: Date.now() - startedAt }));
      if (reading.executable) {
        emitBotLog(
          "ok",
          BOT_MESSAGES.signal({ symbol: reading.symbol, side: reading.direction, strength: reading.strength }),
        );
      } else {
        emitBotLog(
          "warn",
          BOT_MESSAGES.noSignal({ symbol: reading.symbol, reason: reading.shortReason ?? "no confirmed setup" }),
        );
      }

      // The result card's lot default follows the broker's own minimum.
      const brokerMin = context.volumeMin ?? FALLBACK_LOT_MIN;
      const currentLot = Number.parseFloat(lot);
      if (!Number.isFinite(currentLot) || currentLot < brokerMin) setLot(brokerMin.toFixed(2));

      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setResultId(id);
      const entry: HistoryEntry = {
        id,
        at: Date.now(),
        chart,
        thumb: thumb ?? chart,
        result: reading,
        executed: false,
        tickets: [],
      };
      const nextHistory = [entry, ...readHistory(email)];
      setHistory(nextHistory);
      writeHistory(email, nextHistory);
    } catch (analyzeError) {
      const message = analyzeError instanceof Error ? analyzeError.message : "The analysis failed.";
      setError(message);
      emitBotLog("error", BOT_MESSAGES.failure({ symbol: wanted, reason: message }));
    } finally {
      releaseAnalyze();
      setAnalyzing(false);
    }
  };

  /**
   * BEST SETUP — scan every symbol the bridge lists on the chosen timeframe
   * and rank them by strength (Strong first), then confidence. Bridge-only:
   * quotes and candles come from the broker's own endpoints.
   */
  const scanBestSetups = async () => {
    if (bestScanning) return;
    const creds = credentials();
    if (!creds) {
      setBestError("No MT5 account is saved on this device — add it on the MetaTrader page first.");
      return;
    }
    setBestError(null);
    setBestResults([]);
    setBestProgress({ done: 0, total: 0 });
    setBestScanning(true);
    bestCancel.current = false;
    const releaseAnalyze = beginAnalyzeRequest();
    try {
      const reply = await fetchBrokerSymbols(creds);
      if (!reply.ok) {
        setBestError(reply.message);
        return;
      }
      const list = reply.symbols;
      setBestProgress({ done: 0, total: list.length });
      const collected: BestSetupEntry[] = [];
      const higherTimeframe = HIGHER_TIMEFRAME[timeframe] ?? null;
      let cursor = 0;
      let done = 0;
      const worker = async () => {
        while (!bestCancel.current) {
          const index = cursor;
          cursor += 1;
          if (index >= list.length) return;
          const entry = list[index]!;
          try {
            const quote = await fetchBrokerQuote(creds, entry.name);
            if ("failure" in quote) continue;
            const resolvedSymbol = quote.quote.symbol;
            const [series, higherSeries] = await Promise.all([
              fetchLiveCandles(creds, resolvedSymbol, BRIDGE_TIMEFRAME[timeframe]),
              higherTimeframe
                ? fetchLiveCandles(creds, resolvedSymbol, BRIDGE_TIMEFRAME[higherTimeframe])
                : Promise.resolve(null),
            ]);
            if (!series.ok || series.candles.length < MIN_SCANNER_CANDLES) continue;
            const context: BrokerContext = {
              symbol: quote.quote.symbol,
              bid: quote.quote.bid,
              ask: quote.quote.ask,
              digits: quote.quote.digits,
              minDistance: quote.quote.minDistance,
              ...(quote.quote.volumeMin !== undefined ? { volumeMin: quote.quote.volumeMin } : {}),
              ...(quote.quote.volumeMax !== undefined ? { volumeMax: quote.quote.volumeMax } : {}),
              ...(quote.quote.volumeStep !== undefined ? { volumeStep: quote.quote.volumeStep } : {}),
            };
            const reading = analyzeScannerChart({
              symbol: resolvedSymbol,
              timeframe,
              candlesAreCompleted: true,
              candles: series.candles.map((candle) => ({
                time: candle.time,
                open: candle.open,
                high: candle.high,
                low: candle.low,
                close: candle.close,
              })),
              ...(higherSeries?.ok
                ? {
                    higherTimeframeCandles: higherSeries.candles.map((candle) => ({
                      time: candle.time,
                      open: candle.open,
                      high: candle.high,
                      low: candle.low,
                      close: candle.close,
                    })),
                  }
                : {}),
              bid: context.bid,
              ask: context.ask,
              digits: context.digits,
              minStopDistance: context.minDistance,
            });
            collected.push({ analysis: reading, broker: context });
          } catch {
            /* one symbol failed — keep scanning the rest */
          } finally {
            done += 1;
            if (!bestCancel.current) setBestProgress({ done, total: list.length });
          }
        }
      };
      const workers = Math.max(1, Math.min(4, list.length));
      await Promise.all(Array.from({ length: workers }, () => worker()));
      const ranked = [...collected].sort(
        (a, b) =>
          STRENGTH_ORDER[a.analysis.strength] - STRENGTH_ORDER[b.analysis.strength] ||
          b.analysis.confidencePercent - a.analysis.confidencePercent ||
          a.analysis.symbol.localeCompare(b.analysis.symbol),
      );
      setBestResults(ranked);
    } catch (bestScanError) {
      setBestError(bestScanError instanceof Error ? bestScanError.message : "The best-setup scan failed.");
    } finally {
      releaseAnalyze();
      setBestScanning(false);
    }
  };

  /** Pick a ranked row: show its result card and switch back to the scanner. */
  const pickBest = (entry: BestSetupEntry) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setChart(null);
    setThumb(null);
    setSymbol(entry.analysis.symbol);
    setTimeframe(entry.analysis.timeframe);
    setBroker(entry.broker);
    setResult(entry.analysis);
    setResultId(id);
    setExecResult(null);
    setExecStage(null);
    setError(null);
    setView("scan");
    const nextHistory = [
      {
        id,
        at: Date.now(),
        chart: null,
        thumb: null,
        result: entry.analysis,
        executed: false,
        tickets: [],
      },
      ...readHistory(email),
    ];
    setHistory(nextHistory);
    writeHistory(email, nextHistory);
  };

  const direction = result?.direction ?? null;
  const isTrade = direction === "BUY" || direction === "SELL";
  const directionBorder =
    direction === "BUY"
      ? "border-emerald-400/60"
      : direction === "SELL"
        ? "border-rose-400/60"
        : "border-border";

  const orderSymbol = broker?.symbol ?? result?.symbol ?? symbol.trim();
  const lotValue = Number.parseFloat(lot);
  const tradesValue = Number.parseInt(trades, 10);
  const lotMin = broker?.volumeMin ?? FALLBACK_LOT_MIN;
  const lotMax = broker?.volumeMax ?? FALLBACK_LOT_MAX;
  const lotStep = broker?.volumeStep ?? FALLBACK_LOT_STEP;
  const stepCount = (lotValue - lotMin) / lotStep;
  const lotOnStep = Number.isFinite(stepCount) && Math.abs(stepCount - Math.round(stepCount)) < 1e-6;

  const levelsValid =
    !!result &&
    result.entry !== null &&
    result.stopLoss !== null &&
    result.takeProfit1 !== null &&
    ((direction === "BUY" && result.stopLoss < result.entry && result.takeProfit1 > result.entry) ||
      (direction === "SELL" && result.stopLoss > result.entry && result.takeProfit1 < result.entry));

  const canExecute = useMemo(() => {
    if (!result || !isTrade || !direction) return false;
    return result.executable && levelsValid;
  }, [result, isTrade, direction, levelsValid]);

  const blockedReason = useMemo(() => {
    if (!result) return "Pick a symbol and press Analyze first.";
    if (!isTrade || !direction) {
      return result.shortReason ?? "Blocked: no direction to execute.";
    }
    if (!result.executable || !levelsValid) {
      return result.shortReason ?? "Blocked: no valid SL/TP levels for this signal.";
    }
    if (!orderSymbol) return "The symbol could not be resolved — analyze again.";
    if (!levelsValid) return "Blocked: the stop/targets are not on the correct side of the entry.";
    if (!Number.isFinite(lotValue) || lotValue < lotMin || lotValue > lotMax)
      return `Lot size must be between ${lotMin} and ${lotMax} on this symbol.`;
    if (!lotOnStep) return `Lot size must be in steps of ${lotStep} on this symbol.`;
    if (!Number.isInteger(tradesValue) || tradesValue < 1 || tradesValue > MAX_TRADES)
      return `Number of trades must be between 1 and ${MAX_TRADES}.`;
    return null;
  }, [result, isTrade, direction, orderSymbol, levelsValid, lotValue, lotMin, lotMax, lotOnStep, lotStep, tradesValue]);

  const execute = async () => {
    if (!result || blockedReason) {
      setError(blockedReason ?? "Nothing to execute.");
      return;
    }
    const creds = credentials();
    if (!creds) {
      setError("No MT5 account is saved on this device — add it on the MetaTrader page first.");
      return;
    }
    const side = direction as "BUY" | "SELL";
    const robotName = activeRobotName();
    const stopLoss = result.stopLoss ?? 0;
    const takeProfit = result.takeProfit1 ?? 0;
    const digits = broker?.digits ?? result.digits;
    const orderLot = lotForStrength(lotValue, result.strength, { min: lotMin, max: lotMax, step: lotStep });
    const orderTrades = tradesForStrength(tradesValue, result.strength);
    const emitResult = (detail: Record<string, unknown>) => {
      window.dispatchEvent(new CustomEvent("eamp:execution-result", { detail }));
    };
    setExecuting(true);
    setExecStage("Sending to MT5…");
    setExecResult(null);
    // Open the same rounded bot bubble/log used by auto trading.
    window.triggerExecutionToast?.(robotName, undefined, {
      symbol: orderSymbol,
      lot_size: orderLot,
      max_trades: orderTrades,
      direction: side,
      stopLoss,
      takeProfit,
    });
    try {
      const reply = await executeAnalysedSignal({
        credentials: creds,
        symbol: orderSymbol,
        direction: side,
        analysisEntry: result.entry ?? undefined,
        lotSize: orderLot,
        trades: orderTrades,
        stopLoss,
        takeProfit,
        comment: robotName,
      });
      const sentStopLoss = reply.stopLoss ?? stopLoss;
      const sentTakeProfit = reply.takeProfit ?? takeProfit;
      for (const order of reply.orders) {
        if (order.status === "executed") {
          emitResult({
            ok: true,
            status: "executed",
            message: `TRADE ${order.index}/${orderTrades} EXECUTED`,
            symbol: orderSymbol,
            side,
            lotSize: orderLot,
            entry: order.entry,
            stopLoss: sentStopLoss,
            takeProfit: sentTakeProfit,
            robotName,
            index: order.index,
            total: orderTrades,
            digits,
            ...(order.ticket ? { orderId: order.ticket } : {}),
          });
        } else {
          emitResult({
            ok: false,
            status: "failed",
            message: `TRADE ${order.index}/${orderTrades} FAILED — ${order.error ?? "order failed"}`,
            symbol: orderSymbol,
            side,
            lotSize: orderLot,
            entry: 0,
            stopLoss: sentStopLoss,
            takeProfit: sentTakeProfit,
            robotName,
            index: order.index,
            total: orderTrades,
            digits,
          });
        }
      }
      if (reply.orders.length === 0 && !reply.ok) {
        emitResult({
          ok: false,
          status: "failed",
          message: reply.message,
          symbol: orderSymbol,
          side,
          lotSize: orderLot,
          stopLoss: sentStopLoss,
          takeProfit: sentTakeProfit,
          robotName,
          total: orderTrades,
          digits,
        });
      }
      const tickets = reply.orders
        .filter((order) => order.status === "executed" && order.ticket)
        .map((order) => String(order.ticket));
      setExecResult({ ok: reply.ok && tickets.length > 0, message: reply.message, tickets });
      setExecStage(
        reply.ok && tickets.length > 0 ? `Confirmed · ticket ${tickets[0] ?? "—"}` : `Failed · ${reply.message}`,
      );
      if (reply.ok && tickets.length > 0) {
        const nextHistory = history.map((entry) =>
          entry.id === resultId ? { ...entry, executed: true, tickets } : entry,
        );
        setHistory(nextHistory);
        writeHistory(email, nextHistory);
      }
    } catch (executeError) {
      const message = executeError instanceof Error ? executeError.message : "The order failed.";
      emitResult({
        ok: false,
        status: "failed",
        message,
        symbol: orderSymbol,
        side,
        lotSize: orderLot,
        stopLoss,
        takeProfit,
        robotName,
        total: orderTrades,
        digits,
      });
      setExecResult({ ok: false, message, tickets: [] });
      setExecStage(`Failed · ${message}`);
    } finally {
      setExecuting(false);
    }
  };

  const filteredSymbols = useMemo(() => {
    const query = symbol.trim().toUpperCase();
    const list = query
      ? symbols.filter(
          (entry) =>
            entry.name.toUpperCase().includes(query) || entry.description.toUpperCase().includes(query),
        )
      : symbols;
    return list.slice(0, 60);
  }, [symbol, symbols]);

  const resetScan = () => {
    setChart(null);
    setThumb(null);
    setOcr({ status: "idle" });
    setResult(null);
    setResultId(null);
    setBroker(null);
    setExecResult(null);
    setExecStage(null);
    setError(null);
  };

  return (
    <div className="scanner-readable flex min-h-screen flex-col bg-background pb-safe-nav text-foreground">
      <header className="mx-auto flex w-full max-w-md items-center gap-2 px-4 pb-3 pt-safe">
        <button
          type="button"
          onClick={() => void navigate({ to: "/app/home" })}
          aria-label="Back"
          className="flex size-9 items-center justify-center rounded-full border border-border bg-card"
        >
          <ChevronLeft className="size-5" />
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-black tracking-wide">AI SCANNER</p>
          <p className="truncate text-[10px] font-bold uppercase tracking-[0.14em] text-muted-foreground">
            Chart read on this device · live bridge candles
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            if (view === "best") {
              bestCancel.current = true;
              setView("scan");
            } else {
              setView("best");
              void scanBestSetups();
            }
          }}
          disabled={bestScanning && view === "scan"}
          className="shrink-0 rounded-full border border-border bg-card px-3 py-1.5 text-[11px] font-bold disabled:opacity-40"
        >
          {view === "best" ? "Scanner" : "Best setup"}
        </button>
        <button
          type="button"
          onClick={() => setHistoryOpen(true)}
          className="shrink-0 rounded-full border border-border bg-card px-3 py-1.5 text-[11px] font-bold"
        >
          History
        </button>
      </header>

      <main className="mx-auto w-full max-w-md flex-1 space-y-3 px-4">
        {view === "best" ? (
          <>
            <div className="rounded-2xl border border-border bg-card p-3">
              <p className="text-[10px] font-black uppercase tracking-[0.14em] text-muted-foreground">
                Best setup · {timeframe}
              </p>
              <p className="mt-1 text-[12px] text-muted-foreground">
                Scans every symbol from your bridge and ranks it by strength, Strong first.
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {SCANNER_TIMEFRAMES.map((option) => (
                  <button
                    key={option}
                    type="button"
                    onClick={() => setTimeframe(option)}
                    disabled={bestScanning}
                    className={`min-w-11 rounded-full border px-2.5 py-1 text-[11px] font-bold disabled:opacity-40 ${
                      timeframe === option
                        ? "border-primary bg-primary/15 text-primary"
                        : "border-border bg-background text-muted-foreground"
                    }`}
                  >
                    {option}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void scanBestSetups()}
                disabled={bestScanning}
                className="mt-3 flex h-10 w-full items-center justify-center gap-2 rounded-full bg-primary text-[12px] font-black tracking-wide text-primary-foreground disabled:opacity-40"
              >
                {bestScanning ? <Loader2 className="size-4 animate-spin" /> : "Scan all symbols"}
              </button>
            </div>

            {bestError && (
              <p className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
                {bestError}
              </p>
            )}

            {bestScanning && (
              <p className="flex items-center justify-center gap-2 text-[11px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                Scanning broker symbols… {bestProgress.done}/{bestProgress.total}
              </p>
            )}

            {!bestScanning && !bestError && bestResults.length === 0 && (
              <p className="pt-4 text-center text-[12px] text-muted-foreground">
                No readable symbols came back. Press Scan all symbols to try again.
              </p>
            )}

            <div className="space-y-2">
              {bestResults.map((entry) => (
                <button
                  key={entry.analysis.symbol}
                  type="button"
                  onClick={() => pickBest(entry)}
                  className="flex w-full items-center gap-3 rounded-xl border border-border bg-card p-3 text-left"
                >
                  <span
                    className={`shrink-0 rounded-full border px-2 py-0.5 text-[9px] font-black tracking-[0.1em] ${
                      STRENGTH_CLASS[entry.analysis.strength]
                    }`}
                  >
                    {STRENGTH_LABEL[entry.analysis.strength]}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12px] font-black">
                      {entry.analysis.symbol} · {entry.analysis.direction}
                    </span>
                    <span className="block truncate text-[10px] text-muted-foreground">
                      {entry.analysis.confidencePercent}% · {
                        entry.analysis.shortReason ?? "All confirmation rules passed"
                      }
                    </span>
                  </span>
                  <span className="shrink-0 text-[10px] font-bold tabular-nums text-muted-foreground">
                    {entry.analysis.price === null
                      ? "—"
                      : formatPrice(entry.analysis.price, entry.analysis.digits)}
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : (
        <>
        {/* ── UPLOAD (optional) ──────────────────────────────────────── */}
        {!result && (
          <>
            <div
              className="rounded-2xl border-2 border-dashed border-border bg-card/60 p-4"
              onClick={() => fileRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") fileRef.current?.click();
              }}
            >
              {chart ? (
                <div className="flex flex-col items-center gap-3">
                  <img
                    src={chart}
                    alt="Your uploaded chart"
                    onClick={(event) => {
                      event.stopPropagation();
                      setPreviewOpen(true);
                    }}
                    className="max-h-[42vh] w-auto max-w-full rounded-xl object-contain"
                  />
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      fileRef.current?.click();
                    }}
                    className="rounded-full border border-border bg-card px-4 py-1.5 text-[12px] font-bold"
                  >
                    Change
                  </button>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2 py-6 text-center">
                  <ImagePlus className="size-8 text-muted-foreground" />
                  <p className="text-[13px] font-bold">Upload your MT5 chart</p>
                  <p className="text-[11px] text-muted-foreground">
                    Optional — take a screenshot of your own chart and the symbol/timeframe are read on this
                    device.
                  </p>
                </div>
              )}
            </div>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(event) => void pick(event.target.files?.[0])}
            />

            {ocr.status === "reading" && (
              <p className="flex items-center justify-center gap-2 text-[11px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                Reading the chart on this device… {Math.round(ocr.progress * 100)}%
              </p>
            )}
            {ocr.status === "done" && (
              <p className="text-center text-[11px] text-muted-foreground">
                Read from the screenshot:{" "}
                <span className="font-bold text-foreground">{ocr.symbol || "symbol not found"}</span>
                {ocr.timeframe ? ` · ${ocr.timeframe}` : ""} — edit below if it is wrong.
              </p>
            )}
            {ocr.status === "failed" && (
              <p className="text-center text-[11px] text-amber-400">
                Could not read the screenshot ({ocr.message}) — pick the symbol and timeframe below.
              </p>
            )}
            {ocr.status === "done" && !ocr.symbol && (
              <p className="text-center text-[11px] text-amber-400">
                No symbol was visible in the screenshot — pick it below.
              </p>
            )}

            {/* ── SYMBOL + TIMEFRAME (editable, OCR is only a suggestion) ── */}
            <div className="rounded-2xl border border-border bg-card p-3">
              <div className="flex items-center justify-between">
                <p className="text-[10px] font-black uppercase tracking-[0.14em] text-muted-foreground">
                  Symbol on your broker
                </p>
                {symbolsState === "loading" && <Loader2 className="size-3.5 animate-spin text-muted-foreground" />}
              </div>
              <div className="relative mt-1">
                <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-2">
                  <Search className="size-4 shrink-0 text-muted-foreground" />
                  <input
                    value={symbol}
                    onChange={(event) => {
                      setSymbol(event.target.value);
                      setSymbolsOpen(true);
                    }}
                    onFocus={() => {
                      setSymbolsOpen(true);
                      void loadSymbols();
                    }}
                    placeholder="Search all broker symbols, e.g. BTCUSD"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    className="w-full min-w-0 bg-transparent py-2.5 text-[13px] font-bold uppercase outline-none placeholder:normal-case placeholder:font-normal placeholder:text-muted-foreground"
                  />
                  {symbol && (
                    <button
                      type="button"
                      aria-label="Clear symbol"
                      onClick={() => {
                        setSymbol("");
                        setSymbolsOpen(true);
                      }}
                      className="shrink-0 text-muted-foreground"
                    >
                      <X className="size-4" />
                    </button>
                  )}
                </div>

                {/*
                 * THE PANEL ONLY COVERS THE CARD WHEN IT HAS ROWS TO SHOW.
                 * It used to open for status messages too (loading / "could not
                 * load" / no match), and since it is absolutely positioned it
                 * sat on top of the Timeframe chips — the chips looked clipped
                 * behind a box that held one line of text. Those messages now
                 * live under the field (see below), so the card flow is never
                 * covered by an empty panel.
                 */}
                {symbolsOpen && symbolsState === "loading" && (
                  <div className="absolute left-0 right-0 top-full z-30 mt-1 flex items-center gap-2 rounded-xl border border-border bg-popover px-3 py-2 shadow-lg">
                    <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
                    <span className="text-[11px] text-muted-foreground">Loading broker symbols…</span>
                  </div>
                )}

                {symbolsOpen && symbolsState === "ready" && filteredSymbols.length > 0 && (
                  <div className="absolute left-0 right-0 top-full z-30 mt-1 max-h-56 overflow-y-auto rounded-xl border border-border bg-popover shadow-lg">
                    {filteredSymbols.map((entry) => (
                      <button
                        key={entry.name}
                        type="button"
                        onClick={() => {
                          setSymbol(entry.name);
                          setSymbolsOpen(false);
                        }}
                        className="flex w-full items-center justify-between gap-2 border-b border-border/60 px-3 py-2 text-left last:border-b-0"
                      >
                        <span className="truncate text-[12px] font-bold">{entry.name}</span>
                        <span className="max-w-[52%] shrink-0 truncate text-[10px] text-muted-foreground">
                          {entry.description}
                        </span>
                      </button>
                    ))}
                    {symbols.length > filteredSymbols.length && (
                      <p className="px-3 py-1.5 text-[10px] text-muted-foreground">
                        Showing {filteredSymbols.length} of {symbols.length} broker symbols — type to narrow.
                      </p>
                    )}
                  </div>
                )}
              </div>

              {symbolsState === "error" && (
                <p className="mt-1.5 text-[10px] leading-relaxed text-amber-400">
                  {symbolsMessage}{" "}
                  <button
                    type="button"
                    onClick={() => void loadSymbols()}
                    className="font-bold underline underline-offset-2"
                  >
                    Retry
                  </button>
                </p>
              )}
              {symbolsState === "ready" && symbolsOpen && filteredSymbols.length === 0 && (
                <p className="mt-1.5 text-[10px] text-muted-foreground">
                  No broker symbol matches “{symbol.trim()}” — you can still analyze it by typing it.
                </p>
              )}

              <p className="mt-2 text-[10px] font-black uppercase tracking-[0.14em] text-muted-foreground">
                Timeframe
              </p>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {SCANNER_TIMEFRAMES.map((option) => (
                  <button
                    key={option}
                    type="button"
                    onClick={() => setTimeframe(option)}
                    className={`min-w-11 rounded-full border px-2.5 py-1 text-[11px] font-bold ${
                      timeframe === option
                        ? "border-primary bg-primary/15 text-primary"
                        : "border-border bg-background text-muted-foreground"
                    }`}
                  >
                    {option}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              onClick={() => void analyze()}
              disabled={!symbol.trim() || analyzing}
              className="flex h-12 w-full items-center justify-center rounded-full bg-primary text-[14px] font-black tracking-wide text-primary-foreground disabled:opacity-40"
            >
              {analyzing ? <Loader2 className="size-5 animate-spin" /> : "Analyze"}
            </button>

            {error && (
              <p className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
                {error}
              </p>
            )}

            <p className="pt-1 text-center text-[10px] leading-relaxed text-muted-foreground">
              Analysis is rule-based on your broker's own candles: EMA 50/200, market structure, RSI(14) and
              ATR(14). Educational only, not financial advice.
            </p>
          </>
        )}

        {/* ── RESULT ─────────────────────────────────────────────────── */}
        {result && (
          <>
            {chart && thumb && (
              <div
                role="button"
                tabIndex={0}
                onClick={() => setPreviewOpen(true)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") setPreviewOpen(true);
                }}
                className="flex w-full items-center gap-3 rounded-xl border border-border bg-card p-2 text-left"
              >
                <img src={thumb} alt="Analyzed chart" className="h-14 w-10 rounded-md object-cover" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[11px] font-bold uppercase tracking-[0.14em] text-muted-foreground">
                    Your chart
                  </span>
                  <span className="block text-[12px] font-bold">Tap to view full screen</span>
                </span>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    fileRef.current?.click();
                  }}
                  className="shrink-0 rounded-full border border-border px-3 py-1 text-[11px] font-bold"
                >
                  Change
                </button>
              </div>
            )}

            <div className={`relative rounded-2xl border-2 ${directionBorder} bg-card p-4`}>
              <div className="flex items-center justify-between gap-2 text-[12px] font-black tabular-nums">
                <span className="min-w-0 truncate">{result.symbol || orderSymbol || "UNKNOWN SYMBOL"}</span>
                <span className="shrink-0 text-muted-foreground">{result.timeframe}</span>
                <span className="shrink-0">{formatPrice(result.price, result.digits)}</span>
              </div>

              <p className="mt-3 text-[9px] font-black uppercase tracking-[0.2em] text-muted-foreground">
                Recommendation
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                {result.direction === "BUY" ? (
                  <ArrowUp className="size-7 text-emerald-400" />
                ) : (
                  <ArrowDown className="size-7 text-rose-400" />
                )}
                <span
                  className={`text-[28px] font-black leading-none ${
                    result.direction === "BUY" ? "text-emerald-400" : "text-rose-400"
                  }`}
                >
                  {result.direction}
                </span>
                <span
                  className={`ml-auto rounded-full border px-2 py-0.5 text-[9px] font-black tracking-[0.1em] ${STRENGTH_CLASS[result.strength]}`}
                >
                  {STRENGTH_LABEL[result.strength]} · {result.confidencePercent}%
                </span>
              </div>
              <p className="mt-2 text-[12px] leading-snug">
                {result.executable
                  ? result.summary
                  : `${result.direction} ${STRENGTH_LABEL[result.strength]} — ${
                      result.shortReason ?? "Blocked: no SL/TP levels."
                    }`}
              </p>

              {result.entry !== null ? (
                <div className="mt-3 rounded-xl border border-border p-3">
                  <p className="text-[9px] font-black uppercase tracking-[0.18em] text-muted-foreground">
                    Trade suggestion
                  </p>
                  <div className="mt-1.5 space-y-1 text-[12px] font-bold tabular-nums">
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground">Entry</span>
                      <span>{formatPrice(result.entry, result.digits)}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground">Stop Loss</span>
                      <span className="text-rose-400">{formatPrice(result.stopLoss, result.digits)}</span>
                    </div>
                    <div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5">
                      <span className="text-muted-foreground">Take Profit</span>
                      <span className="text-emerald-400">
                        {formatPrice(result.takeProfit1, result.digits)} /{" "}
                        {formatPrice(result.takeProfit2, result.digits)} /{" "}
                        {formatPrice(result.takeProfit3, result.digits)}
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="mt-3 rounded-xl border border-border p-3 text-[12px]">
                  <p className="font-black">
                    {result.direction} · {STRENGTH_LABEL[result.strength]}
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    {result.shortReason ?? "Blocked: no SL/TP levels."}
                  </p>
                  <p className="mt-1 text-[10px] text-muted-foreground">
                    This signal will be placed with the strength-based lot.
                  </p>
                </div>
              )}

              <details className="mt-3 rounded-xl border border-border bg-background/40 px-3 py-2 text-[10px] text-muted-foreground">
                <summary className="cursor-pointer list-none text-[10px] font-bold uppercase tracking-[0.14em]">
                  Why this decision
                </summary>
                <div className="mt-1.5 space-y-0.5 leading-relaxed">
                  {result.reasons.map((reason, index) => (
                    <p key={index}>• {reason}</p>
                  ))}
                  <p>Trend: {result.why.trend}</p>
                  <p>EMA position: {result.why.emaPosition}</p>
                  <p>RSI: {result.why.rsi}</p>
                  <p>Structure: {result.why.structure}</p>
                  <p>Tie-break: {result.why.tieBreak}</p>
                  <p>
                    Final scores — BUY: {result.why.bullScore.toFixed(1)} · SELL:{" "}
                    {result.why.bearScore.toFixed(1)}
                  </p>
                </div>
              </details>

              <details className="mt-3 rounded-xl border border-border bg-background/40 px-3 py-2 text-[10px] text-muted-foreground">
                <summary className="cursor-pointer list-none text-[10px] font-bold uppercase tracking-[0.14em]">
                  Debug data
                </summary>
                <div className="mt-1.5 space-y-0.5 font-mono tabular-nums">
                  <p>First candle: {formatCandleTime(result.firstCandleTime)}</p>
                  <p>Last candle: {formatCandleTime(result.lastCandleTime)}</p>
                  <p>Candles used: {result.candleCount}</p>
                  <p>
                    Last close: {result.lastClose === null ? "—" : formatPrice(result.lastClose, result.digits)}
                  </p>
                  <p>
                    EMA50: {result.ema50 === null ? "—" : formatPrice(result.ema50, result.digits)} · EMA200:{" "}
                    {result.ema200 === null ? "—" : formatPrice(result.ema200, result.digits)}
                  </p>
                  <p>RSI(14): {result.rsi === null ? "—" : result.rsi.toFixed(1)}</p>
                  <p>
                    Higher timeframe: {result.higherTimeframe ?? "—"} ·{" "}
                    {result.higherTimeframeTrend ?? "—"}
                  </p>
                  <p>
                    Strength: {STRENGTH_LABEL[result.strength]} · Confidence: {result.confidencePercent}% · Rules:{" "}
                    {result.rulesPassed}/{result.rulesTotal}
                  </p>
                  <p>
                    Score — BUY: {result.bullScore.toFixed(1)} · SELL: {result.bearScore.toFixed(1)}
                  </p>
                </div>
              </details>

            </div>

            <div className="grid grid-cols-2 gap-2">
                  {[
                    {
                      label: "Lot size",
                      value: lot,
                      set: setLot,
                      min: lotMin,
                      max: lotMax,
                      step: lotStep,
                      integer: false,
                    },
                    {
                      label: "Number of trades",
                      value: trades,
                      set: setTrades,
                      min: 1,
                      max: MAX_TRADES,
                      step: 1,
                      integer: true,
                    },
                  ].map((field) => {
                    const numeric = Number.parseFloat(field.value);
                    const bump = (delta: number) => {
                      const next = Math.min(
                        field.max,
                        Math.max(field.min, (Number.isFinite(numeric) ? numeric : field.min) + delta),
                      );
                      field.set(field.integer ? String(Math.round(next)) : next.toFixed(2));
                    };
                    return (
                      <div key={field.label} className="rounded-xl border border-border bg-card p-2">
                        <p className="text-[9px] font-bold uppercase tracking-[0.14em] text-muted-foreground">
                          {field.label}
                        </p>
                        <div className="mt-1 flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => bump(-field.step)}
                            aria-label={`Decrease ${field.label}`}
                            className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border"
                          >
                            <Minus className="size-3.5" />
                          </button>
                          <input
                            type="number"
                            inputMode="decimal"
                            value={field.value}
                            min={field.min}
                            max={field.max}
                            step={field.step}
                            onChange={(event) => field.set(event.target.value)}
                            className="w-full min-w-0 rounded-md border border-border bg-background px-1 py-1 text-center text-[13px] font-black tabular-nums outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => bump(field.step)}
                            aria-label={`Increase ${field.label}`}
                            className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border"
                          >
                            <Plus className="size-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>

            <button
              type="button"
              onClick={() => void execute()}
              disabled={executing || blockedReason !== null}
              className="flex h-12 w-full items-center justify-center rounded-full bg-primary text-[14px] font-black tracking-wide text-primary-foreground disabled:opacity-40"
            >
              {executing ? (
                <Loader2 className="size-5 animate-spin" />
              ) : canExecute ? (
                `EXECUTE ${direction ?? "SIGNAL"}`
              ) : (
                "CANNOT EXECUTE"
              )}
            </button>
            {blockedReason && (
              <p className="text-[11px] text-amber-400">
                Blocked: {blockedReason.replace(/^Blocked:\s*/i, "")}
              </p>
            )}

            {(execStage || execResult) && (
              <div className="rounded-xl border border-border bg-card p-3 text-[12px]">
                <p className="font-black">{execStage ?? "—"}</p>
                {execResult && (
                  <>
                    <p className={`mt-1 font-bold ${execResult.ok ? "text-emerald-400" : "text-rose-400"}`}>
                      {execResult.ok ? "Executed" : "Failed"}
                    </p>
                    {execResult.tickets.length > 0 && (
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        MT5 tickets: {execResult.tickets.join(", ")}
                      </p>
                    )}
                    <p className="mt-1 text-[11px] text-muted-foreground">{execResult.message}</p>
                  </>
                )}
              </div>
            )}

            {error && (
              <p className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
                {error}
              </p>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={resetScan}
                className="h-10 flex-1 rounded-full border border-border text-[12px] font-bold"
              >
                New scan
              </button>
              <button
                type="button"
                onClick={() => void analyze()}
                disabled={analyzing}
                className="flex h-10 flex-1 items-center justify-center rounded-full border border-border text-[12px] font-bold disabled:opacity-40"
              >
                {analyzing ? <Loader2 className="size-4 animate-spin" /> : "Re-analyze"}
              </button>
            </div>
          </>
        )}
        </>
        )}
      </main>

      {/* Full-screen chart preview */}
      {previewOpen && chart && (
        <div
          className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/95 p-3"
          onClick={() => setPreviewOpen(false)}
          role="presentation"
        >
          <button
            type="button"
            onClick={() => setPreviewOpen(false)}
            aria-label="Close preview"
            className="absolute right-4 top-4 flex size-10 items-center justify-center rounded-full bg-white/10 text-white"
          >
            <X className="size-5" />
          </button>
          <img src={chart} alt="Your chart, full screen" className="max-h-full max-w-full object-contain" />
        </div>
      )}

      {/* History */}
      {historyOpen && (
        <div className="fixed inset-0 z-[10000] flex flex-col bg-background">
          <header className="flex items-center gap-2 px-4 pb-3 pt-safe">
            <button
              type="button"
              onClick={() => setHistoryOpen(false)}
              aria-label="Close history"
              className="flex size-9 items-center justify-center rounded-full border border-border bg-card"
            >
              <ChevronLeft className="size-5" />
            </button>
            <p className="flex-1 text-[15px] font-black">Analysis history</p>
            {history.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setHistory([]);
                  writeHistory(email, []);
                }}
                aria-label="Clear history"
                className="text-muted-foreground"
              >
                <Trash2 className="size-4" />
              </button>
            )}
          </header>
          <div className="flex-1 space-y-2 overflow-y-auto px-4 pb-8">
            {history.length === 0 && (
              <p className="pt-8 text-center text-[12px] text-muted-foreground">No analyses yet.</p>
            )}
            {history.map((entry) => (
              <button
                key={entry.id}
                type="button"
                onClick={() => {
                  setChart(entry.chart);
                  setThumb(entry.thumb);
                  setOcr({ status: "idle" });
                  setResult(entry.result);
                  setResultId(entry.id);
                  setSymbol(entry.result.symbol);
                  setTimeframe(entry.result.timeframe);
                  setBroker(null);
                  setHistoryOpen(false);
                  setExecResult(null);
                  setExecStage(null);
                }}
                className="flex w-full items-center gap-3 rounded-xl border border-border bg-card p-2 text-left"
              >
                {entry.thumb ? (
                  <img src={entry.thumb} alt="" className="h-14 w-10 rounded-md object-cover" />
                ) : (
                  <span className="flex h-14 w-10 shrink-0 items-center justify-center rounded-md border border-border text-[10px] text-muted-foreground">
                    {entry.result.timeframe}
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12px] font-black">
                    {entry.result.symbol || "Unknown"} · {entry.result.timeframe} · {entry.result.direction}
                  </span>
                  <span className="block truncate text-[10px] text-muted-foreground">
                    {entry.result.entry === null ? "no levels" : `Entry ${formatPrice(entry.result.entry, entry.result.digits)}`}
                    {" · "}
                    {new Date(entry.at).toLocaleString("en-GB", {
                      timeZone: "Africa/Johannesburg",
                      day: "2-digit",
                      month: "short",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                    {entry.executed ? " · executed" : ""}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      <DraggableBotPopup />
      <FixedBottomNav />
    </div>
  );
}

export default AppScanner;
