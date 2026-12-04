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
  Trash2,
  X,
} from "lucide-react";
import { FixedBottomNav } from "@/components/app/FixedBottomNav";
import { useAppState } from "@/lib/app-store";
import { getAppState } from "@/lib/app-store";
import { peekAccessVerdict, requireVerifiedAccess, type AppAccessCheck } from "@/lib/payment-gate";
import {
  executeAnalysedSignal,
  fetchBrokerQuote,
  fetchLiveCandles,
  fiveBarTrendSign,
  readMtCredentials,
} from "@/lib/auto-trade";
import { formatPrice } from "@/components/app/AnalyzeExecuteCard";

/**
 * AI SCANNER — the trader's OWN chart screenshot, read by the vision model.
 *
 * There is no sample chart anywhere: the only chart this page can show is the
 * one the trader uploaded. The model lives behind /api/ai-chart, so no key is
 * ever in the browser. The direction is whatever the analysis returned — an
 * unclear chart becomes NO TRADE with the reason, never a forced side.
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
      { name: "description", content: "Upload a chart screenshot for AI analysis." },
    ],
  }),
  component: AppScanner,
});

type Direction = "BUY" | "SELL" | "NO_TRADE";

type AiResult = {
  symbol: string;
  timeframe: string;
  price: number | null;
  direction: Direction;
  confidence: "low" | "medium" | "high";
  summary: string;
  analysis: string;
  entry: number | null;
  stopLoss: number | null;
  takeProfit1: number | null;
  takeProfit2: number | null;
  takeProfit3: number | null;
  noTradeReason: string;
};

type HistoryEntry = {
  id: string;
  at: number;
  chart: string;
  thumb: string;
  result: AiResult;
  executed: boolean;
  tickets: string[];
};

const UPLOADS_PER_DAY = 20;
const LOT_MIN = 0.01;
const LOT_MAX = 100;
const LOT_STEP = 0.01;

function usageKey(email: string): string {
  return `eamp.aiScanner.usage.${email || "guest"}`;
}
function historyKey(email: string): string {
  return `eamp.aiScanner.history.${email || "guest"}`;
}
function todayKey(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Johannesburg",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function readUsage(email: string): number {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(usageKey(email)) ?? "{}") as {
      day?: string;
      count?: number;
    };
    return parsed.day === todayKey() ? Math.max(0, Number(parsed.count) || 0) : 0;
  } catch {
    return 0;
  }
}
function writeUsage(email: string, count: number): void {
  try {
    window.localStorage.setItem(usageKey(email), JSON.stringify({ day: todayKey(), count }));
  } catch {
    /* storage blocked — the counter still works for this session */
  }
}

function readHistory(email: string): HistoryEntry[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(historyKey(email)) ?? "[]") as unknown;
    return Array.isArray(parsed) ? (parsed as HistoryEntry[]) : [];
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

/** Downscale a picked photo to a data URL the API and the history can hold. */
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

const MT5_TIMEFRAME: Record<string, string | undefined> = {
  M1: "1m",
  M5: "5m",
  M15: "15m",
  M30: "30m",
  H1: "1h",
  H4: "4h",
  D1: "1d",
};

const CONFIDENCE_CLASS: Record<AiResult["confidence"], string> = {
  low: "border-white/15 text-white/55",
  medium: "border-amber-400/40 text-amber-300",
  high: "border-emerald-400/40 text-emerald-300",
};

function AppScanner() {
  const app = useAppState();
  const navigate = useNavigate();
  const email = app.email ?? "";
  const fileRef = useRef<HTMLInputElement>(null);
  const [chart, setChart] = useState<string | null>(null);
  const [thumb, setThumb] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>(() => readHistory(email));
  const [used, setUsed] = useState(() => readUsage(email));
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AiResult | null>(null);
  const [symbolOverride, setSymbolOverride] = useState("");
  const [brokerSymbol, setBrokerSymbol] = useState<string | null>(null);
  const [livePrice, setLivePrice] = useState<number | null>(null);
  /** What the broker's own completed candles show, next to the AI's read. */
  const [candleTrend, setCandleTrend] = useState<"BUY" | "SELL" | null>(null);
  const [lot, setLot] = useState(() => app.settings.lotSize ?? "0.01");
  const [trades, setTrades] = useState("1");
  const [executing, setExecuting] = useState(false);
  const [execStage, setExecStage] = useState<string | null>(null);
  const [execResult, setExecResult] = useState<{ ok: boolean; message: string; tickets: string[] } | null>(null);

  useEffect(() => {
    setHistory(readHistory(email));
    setUsed(readUsage(email));
  }, [email]);

  const pick = async (file: File | null | undefined) => {
    if (!file) return;
    setError(null);
    try {
      const full = await readImage(file, 1400);
      const small = await readImage(file, 320);
      setChart(full);
      setThumb(small);
      setResult(null);
      setExecResult(null);
      setBrokerSymbol(null);
      setLivePrice(null);
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : "Could not read that image.");
    }
  };

  const analyze = async () => {
    if (!chart) return;
    if (used >= UPLOADS_PER_DAY) {
      setError(`You have used all ${UPLOADS_PER_DAY} uploads for today — the counter resets tomorrow.`);
      return;
    }
    setAnalyzing(true);
    setError(null);
    setResult(null);
    setExecResult(null);
    setBrokerSymbol(null);
    setLivePrice(null);
    try {
      const response = await fetch("/api/ai-chart", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          image: chart,
          ...(symbolOverride.trim() ? { symbolHint: symbolOverride.trim() } : {}),
        }),
        signal: AbortSignal.timeout(60_000),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        result?: AiResult;
      };
      if (!response.ok || !payload.ok || !payload.result) {
        throw new Error(payload.error || `The analysis failed (HTTP ${response.status}).`);
      }
      const reading = payload.result;
      setResult(reading);
      setSymbolOverride(reading.symbol);
      const nextUsed = used + 1;
      setUsed(nextUsed);
      writeUsage(email, nextUsed);

      // The broker's own price and spelling, read fresh for the result card.
      const credentials = readMtCredentials(getAppState().mt);
      if (credentials && reading.symbol) {
        const quote = await fetchBrokerQuote(credentials, reading.symbol);
        if ("quote" in quote) {
          setBrokerSymbol(quote.quote.symbol);
          setLivePrice(reading.direction === "BUY" ? quote.quote.ask : quote.quote.bid);
          // Combine the chart read with the broker's own completed candles.
          const bridgeTimeframe = /^\d+m$|^\d+h$|^\d+d$/.test(reading.timeframe.toLowerCase())
            ? reading.timeframe.toLowerCase()
            : MT5_TIMEFRAME[reading.timeframe.toUpperCase()];
          if (bridgeTimeframe) {
            const series = await fetchLiveCandles(credentials, quote.quote.symbol, bridgeTimeframe);
            if (series.ok) {
              const sign = fiveBarTrendSign(series.candles);
              setCandleTrend(sign === 1 ? "BUY" : sign === -1 ? "SELL" : null);
            }
          }
        } else {
          setError(
            quote.failure === "unavailable"
              ? `Symbol not available on your broker: ${reading.symbol}${quote.detail ? ` — ${quote.detail}` : ""}`
              : `Could not read a live price for ${reading.symbol} — ${quote.detail ?? "the bridge did not answer"}`,
          );
        }
      }

      if (reading.symbol) {
        const entry: HistoryEntry = {
          id: `${Date.now()}`,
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
      }
    } catch (analyzeError) {
      setError(analyzeError instanceof Error ? analyzeError.message : "The analysis failed.");
    } finally {
      setAnalyzing(false);
    }
  };

  const direction = result?.direction ?? "NO_TRADE";
  const isTrade = direction === "BUY" || direction === "SELL";
  const directionBorder = isTrade
    ? direction === "BUY"
      ? "border-emerald-400/60"
      : "border-rose-400/60"
    : "border-white/15";
  const directionText = isTrade
    ? direction === "BUY"
      ? "text-emerald-400"
      : "text-rose-400"
    : "text-white/70";
  const symbolForOrder = brokerSymbol ?? result?.symbol ?? symbolOverride.trim();
  const lotValue = Number.parseFloat(lot);
  const tradesValue = Number.parseInt(trades, 10);
  const levelsValid =
    !!result &&
    result.entry !== null &&
    result.stopLoss !== null &&
    result.takeProfit1 !== null &&
    ((direction === "BUY" && result.stopLoss < result.entry && result.takeProfit1 > result.entry) ||
      (direction === "SELL" && result.stopLoss > result.entry && result.takeProfit1 < result.entry));

  const blockedReason = useMemo(() => {
    if (!result) return "Upload a chart and analyze it first.";
    if (!isTrade) return "The analysis returned NO TRADE — nothing will be sent.";
    if (!symbolForOrder) return "The symbol could not be read — type it before executing.";
    if (!levelsValid) return "The stop/targets are not on the correct side of the entry.";
    if (!Number.isFinite(lotValue) || lotValue < LOT_MIN || lotValue > LOT_MAX)
      return `Lot size must be between ${LOT_MIN} and ${LOT_MAX}.`;
    if (Math.round(lotValue / LOT_STEP) * LOT_STEP !== Number(lotValue.toFixed(2)))
      return `Lot size must be in steps of ${LOT_STEP}.`;
    if (!Number.isInteger(tradesValue) || tradesValue < 1 || tradesValue > 20)
      return "Number of trades must be between 1 and 20.";
    return null;
  }, [result, isTrade, symbolForOrder, levelsValid, lotValue, tradesValue]);

  const execute = async () => {
    if (!result || blockedReason) {
      setError(blockedReason ?? "Nothing to execute.");
      return;
    }
    const credentials = readMtCredentials(getAppState().mt);
    if (!credentials) {
      setError("No MT5 account is saved on this device — add it on the MetaTrader page first.");
      return;
    }
    setExecuting(true);
    setExecStage("Sending to MT5…");
    setExecResult(null);
    try {
      const reply = await executeAnalysedSignal({
        credentials,
        symbol: symbolForOrder,
        direction: direction as "BUY" | "SELL",
        lotSize: lotValue,
        trades: tradesValue,
        stopLoss: result.stopLoss ?? 0,
        takeProfit: result.takeProfit1 ?? 0,
        comment: "EA Migrate",
      });
      const tickets = reply.orders
        .filter((order) => order.status === "executed" && order.ticket)
        .map((order) => String(order.ticket));
      setExecResult({ ok: reply.ok, message: reply.message, tickets });
      setExecStage(reply.ok ? `Confirmed · ticket ${tickets[0] ?? "—"}` : `Failed · ${reply.message}`);
      if (reply.ok) {
        const nextHistory = history.map((entry) =>
          entry.chart === chart && entry.result === result
            ? { ...entry, executed: true, tickets }
            : entry,
        );
        setHistory(nextHistory);
        writeHistory(email, nextHistory);
      }
    } catch (executeError) {
      const message = executeError instanceof Error ? executeError.message : "The order failed.";
      setExecResult({ ok: false, message, tickets: [] });
      setExecStage(`Failed · ${message}`);
    } finally {
      setExecuting(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-background pb-safe-nav text-foreground">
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
          <p className="text-[15px] font-black tracking-wide">AI SCANNER</p>
          <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-muted-foreground">
            Upload a chart for AI analysis
          </p>
        </div>
        <button
          type="button"
          onClick={() => setHistoryOpen(true)}
          className="rounded-full border border-border bg-card px-3 py-1.5 text-[11px] font-bold"
        >
          History
        </button>
      </header>

      <main className="mx-auto w-full max-w-md flex-1 space-y-3 px-4">
        {/* ── UPLOAD ─────────────────────────────────────────────────── */}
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
                    className="max-h-[46vh] w-auto max-w-full rounded-xl object-contain"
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
                <div className="flex flex-col items-center gap-2 py-8 text-center">
                  <ImagePlus className="size-8 text-muted-foreground" />
                  <p className="text-[13px] font-bold">Upload your MT5 chart</p>
                  <p className="text-[11px] text-muted-foreground">
                    Take a screenshot of your own chart — gallery or camera.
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

            <p className="text-center text-[11px] text-muted-foreground">
              {used} of {UPLOADS_PER_DAY} uploads used today
            </p>

            <button
              type="button"
              onClick={() => void analyze()}
              disabled={!chart || analyzing}
              className="flex h-12 w-full items-center justify-center rounded-full bg-primary text-[14px] font-black tracking-wide text-primary-foreground disabled:opacity-40"
            >
              {analyzing ? <Loader2 className="size-5 animate-spin" /> : "Analyze"}
            </button>

            {error && (
              <p className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
                {error}
              </p>
            )}

            <p className="pt-2 text-center text-[10px] leading-relaxed text-muted-foreground">
              AI analysis is for educational purposes only. Not financial advice. Always do your own
              research.
            </p>
          </>
        )}

        {/* ── RESULT ─────────────────────────────────────────────────── */}
        {result && (
          <>
            <div
              role="button"
              tabIndex={0}
              onClick={() => setPreviewOpen(true)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") setPreviewOpen(true);
              }}
              className="flex w-full items-center gap-3 rounded-xl border border-border bg-card p-2 text-left"
            >
              {thumb ? (
                <img src={thumb} alt="Analyzed chart" className="h-14 w-10 rounded-md object-cover" />
              ) : null}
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
                className="rounded-full border border-border px-3 py-1 text-[11px] font-bold"
              >
                Change
              </button>
            </div>

            <div className={`rounded-2xl border-2 ${directionBorder} bg-card p-4`}>
              <div className="flex items-center justify-between text-[12px] font-black tabular-nums">
                <span className="truncate">{result.symbol || symbolForOrder || "UNKNOWN SYMBOL"}</span>
                <span className="shrink-0 text-muted-foreground">{result.timeframe}</span>
                <span className="shrink-0">{formatPrice(livePrice ?? result.price)}</span>
              </div>

              {isTrade ? (
                <>
                  <p className="mt-3 text-[9px] font-black uppercase tracking-[0.2em] text-muted-foreground">
                    Recommendation
                  </p>
                  <div className="mt-1 flex items-center gap-2">
                    {direction === "BUY" ? (
                      <ArrowUp className={`size-7 ${directionText}`} />
                    ) : (
                      <ArrowDown className={`size-7 ${directionText}`} />
                    )}
                    <span className={`text-[28px] font-black leading-none ${directionText}`}>{direction}</span>
                    <span
                      className={`ml-auto rounded-full border px-2 py-0.5 text-[9px] font-black uppercase tracking-[0.1em] ${CONFIDENCE_CLASS[result.confidence]}`}
                    >
                      {result.confidence} confidence
                    </span>
                  </div>
                  <p className="mt-2 text-[12px] leading-snug">{result.summary}</p>

                  <div className="mt-3 rounded-xl border border-border p-3">
                    <p className="text-[9px] font-black uppercase tracking-[0.18em] text-muted-foreground">
                      Trade suggestion
                    </p>
                    <div className="mt-1.5 space-y-1 text-[12px] font-bold tabular-nums">
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Entry</span>
                        <span>{formatPrice(result.entry)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Stop Loss</span>
                        <span className="text-rose-400">{formatPrice(result.stopLoss)}</span>
                      </div>
                      <div className="flex flex-wrap justify-between gap-x-3">
                        <span className="text-muted-foreground">Take Profit</span>
                        <span className="text-emerald-400">
                          {formatPrice(result.takeProfit1)} / {formatPrice(result.takeProfit2)} /{" "}
                          {formatPrice(result.takeProfit3)}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="mt-3">
                    <p className="text-[9px] font-black uppercase tracking-[0.18em] text-muted-foreground">
                      Analysis
                    </p>
                    <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{result.analysis}</p>
                  </div>

                  {candleTrend && (
                    <p
                      className={`mt-2 rounded-lg border px-2 py-1.5 text-[11px] ${
                        candleTrend === direction
                          ? "border-emerald-400/30 text-emerald-400"
                          : "border-amber-400/30 text-amber-400"
                      }`}
                    >
                      Live {result.timeframe} candles lean {candleTrend} —{" "}
                      {candleTrend === direction ? "with the AI side." : "against the AI side; the AI side is kept."}
                    </p>
                  )}
                </>
              ) : (
                <div className="mt-3 rounded-xl border border-border bg-background/40 p-3">
                  <p className="text-[16px] font-black">NO TRADE</p>
                  <p className="mt-1 text-[12px] text-muted-foreground">
                    {result.noTradeReason || "The chart was not clear enough for a trade."}
                  </p>
                </div>
              )}
            </div>

            {/* The symbol, when the chart did not carry a readable one. */}
            {!result.symbol && (
              <label className="block rounded-xl border border-border bg-card p-3">
                <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-muted-foreground">
                  Symbol on your broker
                </span>
                <input
                  value={symbolOverride}
                  onChange={(event) => setSymbolOverride(event.target.value)}
                  placeholder="e.g. XAUUSD"
                  className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-[13px] font-bold outline-none"
                />
                <p className="mt-1 text-[10px] text-muted-foreground">
                  Analyze again with this symbol so the live broker price can be read.
                </p>
              </label>
            )}

            {isTrade && (
              <>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    {
                      label: "Lot size",
                      value: lot,
                      set: setLot,
                      min: LOT_MIN,
                      max: LOT_MAX,
                      step: LOT_STEP,
                      integer: false,
                    },
                    {
                      label: "Number of trades",
                      value: trades,
                      set: setTrades,
                      min: 1,
                      max: 20,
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
                  {executing ? <Loader2 className="size-5 animate-spin" /> : `EXECUTE ${direction}`}
                </button>
                {blockedReason && <p className="text-[11px] text-amber-400">Blocked: {blockedReason}</p>}
              </>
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
                onClick={() => {
                  setChart(null);
                  setThumb(null);
                  setResult(null);
                  setExecResult(null);
                  setError(null);
                  setExecStage(null);
                }}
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
                  setResult(entry.result);
                  setSymbolOverride(entry.result.symbol);
                  setHistoryOpen(false);
                  setExecResult(null);
                  setExecStage(null);
                }}
                className="flex w-full items-center gap-3 rounded-xl border border-border bg-card p-2 text-left"
              >
                <img src={entry.thumb} alt="" className="h-14 w-10 rounded-md object-cover" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12px] font-black">
                    {entry.result.symbol || "Unknown"} · {entry.result.timeframe} · {entry.result.direction}
                  </span>
                  <span className="block text-[10px] text-muted-foreground">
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

      <FixedBottomNav />
    </div>
  );
}

export default AppScanner;
