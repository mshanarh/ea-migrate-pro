import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Loader2, RefreshCw, Zap } from "lucide-react";
import { DraggableBotPopup } from "@/components/app/DraggableBotPopup";
import { FixedBottomNav } from "@/components/app/FixedBottomNav";
import { getAppState, useAppState } from "@/lib/app-store";
import { peekAccessVerdict, requireVerifiedAccess, type AppAccessCheck } from "@/lib/payment-gate";
import { AnalyzeExecuteCard } from "@/components/app/AnalyzeExecuteCard";
import { allSymbolsForEvent, isAllowedSymbol } from "@/lib/event-symbols";
import { readCachedCalendar, writeCachedCalendar, fetchCalendar, CALENDAR_TIMEOUT_MS } from "@/lib/calendar-cache";
import {
  directionFlippedForSymbol,
  eventSideLine,
  NEWS_EVENTS,
  PHASE_BADGE,
  resolveRelease,
  sideForSymbol,
  type NewsEventDef,
} from "@/lib/news-events";
import { useTradingPairsStore } from "@/lib/trading-pairs-store";

// ------------------------------------------------------------------ tokens

const HEADING = "text-[13px] font-extrabold uppercase tracking-[0.2em] text-white/70";
const CARD = "rounded-2xl border border-white/10 bg-[#111] p-4";

type FeedState = "loading" | "ready" | "error";

// ------------------------------------------------------------------ page

function FundamentalsPage() {
  const app = useAppState();
  const { tradingPairs } = useTradingPairsStore();
  const search = Route.useSearch();
  /** The signed-in email — the server reads the MT5 record for this user. */
  const userId = app.email;

  /** ALLOWED QUOTES: the mentor's active list, plus the symbols the user's own
   *  robots trade — so an event always resolves to real, tradeable symbols. */
  const allowedSymbols = useMemo(() => {
    const fromMentor = tradingPairs.filter((pair) => pair.active).map((pair) => pair.symbol);
    const fromRobots = app.robots.flatMap((robot) => (robot.pairs ?? []).map((pair) => pair.symbol));
    const seen = new Set<string>();
    const all: string[] = [];
    for (const symbol of [...fromMentor, ...fromRobots]) {
      const clean = (symbol ?? "").trim();
      if (!clean) continue;
      if (seen.has(clean.toUpperCase())) continue;
      seen.add(clean.toUpperCase());
      all.push(clean);
    }
    return all;
  }, [tradingPairs, app.robots]);

  // THE CACHED WEEK PAINTS FIRST. The read is synchronous, so the events are
  // on screen at the first render while the fresh feed loads behind them.
  const [cachedCalendar] = useState(() => readCachedCalendar());
  const [calendar, setCalendar] = useState(() => cachedCalendar?.events ?? []);
  const [feedState, setFeedState] = useState<FeedState>(cachedCalendar ? "ready" : "loading");
  /** When the events on screen were fetched from the feed (ms), or null. */
  const [fetchedAt, setFetchedAt] = useState<number | null>(() => cachedCalendar?.fetchedAt ?? null);
  /** True when the feed failed and the page is showing the last good cache. */
  const [feedStale, setFeedStale] = useState(false);
  /** Why the last load failed, in words, with the retry instruction. */
  const [feedError, setFeedError] = useState<string | null>(null);
  /** A load is in flight — the refresh icon spins without blanking the list. */
  const [refreshing, setRefreshing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(search.event ?? null);

  // The card owns the analyze → lot/trades → execute → per-trade MT5
  // confirmation flow. This page decides WHICH pair the event maps to and the
  // side the event fixed for it.
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);

  /** One calendar fetch at a time — the 30 s poll never overlaps the last one. */
  const calendarInFlight = useRef(false);

  const loadCalendar = useCallback(async (force: boolean) => {
    if (calendarInFlight.current) return;
    calendarInFlight.current = true;
    setRefreshing(true);
    setFeedError(null);
    try {
      const reply = await fetchCalendar(force);
      setCalendar(reply.events);
      setFetchedAt(reply.fetchedAt);
      setFeedStale(reply.stale);
      setFeedError(null);
      setFeedState("ready");
      writeCachedCalendar(reply.events, reply.fetchedAt ?? Date.now());
    } catch (error) {
      console.warn("[fundamentals] calendar fetch failed", error);
      const timedOut =
        error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError");
      // A cached week beats a blank screen: keep it and say it is the last one.
      if (readCachedCalendar()) {
        setFeedStale(true);
        setFeedState("ready");
      } else {
        setCalendar([]);
        setFetchedAt(null);
        setFeedState("error");
      }
      setFeedError(
        timedOut
          ? `the feed did not answer within ${CALENDAR_TIMEOUT_MS / 1000}s — tap Retry`
          : "the feed could not be reached — tap Retry",
      );
    } finally {
      calendarInFlight.current = false;
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadCalendar(false);
  }, [loadCalendar]);

  // The Home pill opens this page with the event already selected.
  useEffect(() => {
    if (search.event) setSelectedId(search.event);
  }, [search.event]);

  // Keep the decorative falling-dollar canvas off this screen — it competes
  // with the numbers the trader is reading.
  useEffect(() => {
    document.body.classList.add("eamp-no-bg-effect");
    return () => document.body.classList.remove("eamp-no-bg-effect");
  }, []);

  const feedTimestamp = useMemo(() => {
    if (!fetchedAt) return null;
    return new Date(fetchedAt).toLocaleString("en-GB", {
      timeZone: "Africa/Johannesburg",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  }, [fetchedAt]);

  // A new event is a new pair choice and a new analysis.
  useEffect(() => {
    setSelectedSymbol(null);
  }, [selectedId]);

  const selected: NewsEventDef | null = selectedId
    ? NEWS_EVENTS.find((event) => event.id === selectedId) ?? null
    : null;
  const release = useMemo(
    () => (selected && calendar.length > 0 ? resolveRelease(selected, calendar) : null),
    [selected, calendar],
  );

  // AROUND RELEASE TIME the page re-reads the calendar every 30 seconds, so the
  // direction switches from EXPECTED to CONFIRMED as soon as the Actual prints.
  const awaitingReleaseMs = release && release.phase === "expected" ? new Date(release.calendar.date).getTime() : NaN;
  useEffect(() => {
    if (!Number.isFinite(awaitingReleaseMs)) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      // The window opens 15 minutes before the release and stays open for an
      // hour after it, in case the feed prints the Actual late.
      if (now >= awaitingReleaseMs - 15 * 60_000 && now <= awaitingReleaseMs + 60 * 60_000) {
        void loadCalendar(true);
      }
    }, 30_000);
    return () => window.clearInterval(id);
  }, [awaitingReleaseMs, loadCalendar]);
  // EVERY NAME THIS EVENT IS QUOTED IN — the account's own pairs first, then
  // the standard catalog, so a USD release offers EURUSD, GBPUSD, USDJPY,
  // gold, oil, bitcoin and the US indices.
  const symbols = useMemo(
    () => (selected ? allSymbolsForEvent(selected.currency, allowedSymbols) : []),
    [selected, allowedSymbols],
  );
  const eventName = selected?.label ?? "event";
  /** The pair the trader TAPPED — never a fallback. */
  const analysisSymbol = selectedSymbol;

  return (
    <div
      data-eamp-bg-host
      className="flex min-h-screen flex-col overflow-x-hidden bg-[#0a0a0a] pb-safe-nav text-white"
      style={{ fontFamily: "var(--app-font)" }}
    >
      <header className="mx-auto flex w-full max-w-md items-center justify-between px-4 pb-2 pt-safe">
        <button
          type="button"
          onClick={() => setSelectedId(null)}
          aria-label={selected ? "Back to events" : "Back"}
          className="flex size-10 items-center justify-center rounded-full border border-white/10 bg-[#141414]"
        >
          {selected ? <ChevronLeft className="size-5 text-white/80" /> : <Zap className="size-5 text-white/70" />}
        </button>
        <div className="text-center">
          <p className="text-[15px] font-black tracking-wide">FUNDAMENTALS</p>
          <p className="text-[10px] font-bold uppercase tracking-[0.22em] text-white/40">
            {selected ? selected.label : "News-event trading"}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadCalendar(true)}
          aria-label="Refresh releases"
          className="flex size-10 items-center justify-center rounded-full border border-white/10 bg-[#141414]"
        >
          <RefreshCw
            className={`size-4 text-white/70 ${refreshing || feedState === "loading" ? "animate-spin" : ""}`}
          />
        </button>
      </header>

      <main className="mx-auto w-full max-w-md flex-1 px-4">
        {/* ── EVENT LIST ─────────────────────────────────────────────── */}
        {!selected && (
          <div className="space-y-2 pb-6">
            <div className="mb-1 flex items-center justify-between px-1">
              <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-white/35">
                {feedTimestamp ? `ForexFactory feed · as of ${feedTimestamp}` : "Tap an event for its release"}
              </p>
              {feedState === "error" && (
                <button
                  type="button"
                  onClick={() => void loadCalendar(true)}
                  className="text-[11px] font-bold text-amber-300"
                >
                  Retry
                </button>
              )}
            </div>

            {feedStale && (
              <p className="rounded-xl border border-amber-400/25 bg-amber-400/5 px-3 py-2 text-[11px] text-amber-200">
                Showing the last calendar saved{feedTimestamp ? ` at ${feedTimestamp}` : ""} — the
                live feed could not be refreshed{feedError ? ` (${feedError})` : ""}.
              </p>
            )}

            {feedState === "loading" && calendar.length === 0 && (
              <div className={`${CARD} flex items-center gap-2 text-[12px] text-white/50`}>
                <Loader2 className="size-4 animate-spin" /> Loading this week&apos;s releases…
              </div>
            )}

            {feedState === "error" && (
              <button
                type="button"
                onClick={() => void loadCalendar(true)}
                className={`${CARD} w-full text-left text-[12px] text-amber-200`}
              >
                Could not load the economic calendar
                {feedError ? ` — ${feedError}` : " — tap to retry"}
              </button>
            )}

            {NEWS_EVENTS.map((event) => {
              const resolved = calendar.length > 0 ? resolveRelease(event, calendar) : null;
              return (
                <button
                  key={event.id}
                  type="button"
                  onClick={() => setSelectedId(event.id)}
                  className={`${CARD} flex w-full items-center justify-between gap-3 text-left active:scale-[0.99]`}
                >
                  <span className="min-w-0">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-[13px] font-bold text-white/95">{event.label}</span>
                      <span className="shrink-0 rounded-md bg-white/10 px-1.5 py-0.5 text-[9px] font-black tracking-wider text-white/60">
                        {event.currency}
                      </span>
                    </span>
                    <span className="mt-0.5 block truncate text-[11px] text-white/40">
                      {!resolved
                        ? "No release in this week's calendar"
                        : resolved.phase === "expected" && resolved.strength
                          ? `${PHASE_BADGE.expected} · ${resolved.event.currency} ${resolved.strength}`
                          : resolved.phase === "confirmed" && resolved.strength
                            ? `${PHASE_BADGE.confirmed} · ${resolved.event.currency} ${resolved.strength}`
                            : resolved.phase === "confirmed"
                              ? `Actual ${resolved.actual} vs forecast ${resolved.forecast}`
                              : resolved.detail}
                    </span>
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-white/30" />
                </button>
              );
            })}
          </div>
        )}

        {/* ── EVENT DETAIL ───────────────────────────────────────────── */}
        {selected && (
          <div className="space-y-3 pb-6">
            {/* ALWAYS SOMETHING: loading / error / content — never a blank body. */}
            {feedState === "loading" && (
              <div className={`${CARD} flex items-center gap-2 text-[12px] text-white/55`}>
                <Loader2 className="size-4 animate-spin" /> Loading {eventName} data…
              </div>
            )}

            {feedState === "error" && (
              <button
                type="button"
                onClick={() => void loadCalendar(true)}
                className={`${CARD} w-full text-left text-[12px] text-amber-200`}
              >
                Could not load {eventName} data
                {feedError ? ` — ${feedError}` : " — tap to retry"}
              </button>
            )}

            {feedState === "ready" && !release && (
              <button
                type="button"
                onClick={() => void loadCalendar(true)}
                className={`${CARD} w-full text-left text-[12px] text-white/60`}
              >
                No {eventName} release in this week&apos;s calendar — tap to refresh
              </button>
            )}

            {feedState === "ready" && release && (
              <>
                {/* Release detail — the read that decides every side below. */}
                <div className={CARD}>
                  <div className="flex items-start justify-between gap-2">
                    <p className={HEADING}>
                      {release.event.label} · {release.event.currency}
                    </p>
                    <span className="shrink-0 text-[9px] font-bold uppercase tracking-[0.14em] text-white/35">
                      {release.calendar.impact} impact
                    </span>
                  </div>
                  <p className="mt-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-white/35">
                    {release.phase === "confirmed" ? "Released" : "Next release"} {release.releaseDate} SAST
                  </p>
                  {release.phase && (
                    <span className="mt-2 inline-block rounded-md border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[9px] font-black uppercase tracking-[0.14em] text-white/60">
                      {PHASE_BADGE[release.phase]}
                    </span>
                  )}
                  <div className="mt-3 grid grid-cols-3 gap-2">
                    {[
                      { label: "ACTUAL", value: release.actual },
                      { label: "FORECAST", value: release.forecast },
                      { label: "PREVIOUS", value: release.previous },
                    ].map((item) => (
                      <div key={item.label} className="rounded-xl bg-white/[0.04] px-2 py-2 text-center">
                        <p className="text-[9px] font-bold uppercase tracking-[0.14em] text-white/35">{item.label}</p>
                        <p className="mt-0.5 text-[13px] font-black tabular-nums text-white/90">{item.value}</p>
                      </div>
                    ))}
                  </div>
                  {release.strength ? (
                    <p className="mt-3 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-[12px] font-bold text-white/85">
                      {eventSideLine(
                        release,
                        symbols[0],
                        symbols[0]
                          ? sideForSymbol(symbols[0], release.event.currency, release.strength)
                          : null,
                      )}
                      {" — every pair below carries its own side."}
                    </p>
                  ) : (
                    <p className="mt-3 text-[12px] text-white/55">{release.detail}</p>
                  )}
                </div>

                {/* PAIRS THAT SUPPORT THIS EVENT — the side badge on every row
                    comes from the event read, never from the pair's candles. */}
                <div className={CARD}>
                  <p className={HEADING}>Pairs for this event</p>
                  <p className="mt-1 text-[12px] text-white/55">
                    {release.phase === "expected"
                      ? `Forecast ${release.forecast} vs previous ${release.previous} — expected side`
                      : release.phase === "confirmed"
                        ? `${release.actual} vs forecast ${release.forecast} — confirmed side`
                        : release.detail}
                    {release.releaseDate ? ` · ${release.releaseDate} SAST` : ""}
                  </p>
                  {symbols.length === 0 ? (
                    <p className="mt-2 text-[12px] text-amber-200">
                      No known pair is affected by {release.event.currency} — add one on the Quotes page.
                    </p>
                  ) : (
                    <>
                      <p className="mt-2 text-[11px] font-bold uppercase tracking-[0.16em] text-white/35">
                        {release.strength
                          ? `${symbols.length} related markets · tap one to analyze`
                          : release.detail}
                      </p>
                      <div className="mt-1.5 space-y-1.5">
                        {symbols.map((symbol) => {
                          const chosen = selectedSymbol === symbol;
                          const mine = isAllowedSymbol(symbol, allowedSymbols);
                          const side = release.strength
                            ? sideForSymbol(symbol, release.event.currency, release.strength)
                            : null;
                          const flipped = directionFlippedForSymbol(release, symbol);
                          return (
                            <button
                              key={symbol}
                              type="button"
                              onClick={() => setSelectedSymbol(symbol)}
                              className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left ${
                                chosen ? "border-white/40 bg-white/10" : "border-transparent bg-white/[0.04]"
                              }`}
                            >
                              <span className="min-w-0 flex-1">
                                <span className="flex min-w-0 items-center gap-1.5 text-[12px] font-bold text-white/85">
                                  <span className="truncate">{symbol}</span>
                                  {mine ? (
                                    <span className="shrink-0 rounded bg-white/10 px-1 py-0.5 text-[8px] font-black uppercase tracking-[0.1em] text-white/45">
                                      allowed
                                    </span>
                                  ) : null}
                                </span>
                                {release.phase && release.strength && (
                                  <span className="mt-0.5 block truncate text-[8px] font-black uppercase tracking-[0.12em] text-white/35">
                                    {PHASE_BADGE[release.phase]}
                                    {flipped ? " · Direction flipped on release" : ""}
                                  </span>
                                )}
                              </span>
                              <span
                                className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-black tracking-wide ${
                                  side === "BUY"
                                    ? "bg-emerald-400/15 text-emerald-300"
                                    : side === "SELL"
                                      ? "bg-rose-400/15 text-rose-300"
                                      : "bg-white/10 text-white/45"
                                }`}
                              >
                                {side ?? "WAIT"}
                              </span>
                              <ChevronRight className="size-4 shrink-0 text-white/30" />
                            </button>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>

                {/* Direction is known in both phases: tap a pair to analyze it. */}
                {release.strength && symbols.length > 0 && !analysisSymbol && (
                  <div className={`${CARD} text-[12px] text-white/55`}>
                    Tap a pair above to analyze it. The event fixes the side; its live candles only
                    price the entry, stop and targets.
                  </div>
                )}

                {/* Analyze the pair the trader tapped, on the event's side. */}
                {release.strength && analysisSymbol && (
                  <AnalyzeExecuteCard
                    userId={userId}
                    symbol={analysisSymbol}
                    forcedSide={sideForSymbol(analysisSymbol, release.event.currency, release.strength)}
                    defaultLot={app.settings.lotSize ?? "0.01"}
                    defaultTrades="1"
                    // News orders carry the news comment — see the card's
                    // orderComment. The bot's own trades keep the robot name.
                    orderComment="Ea migrate news"
                    contextLabel={`Analyze · ${release.event.label}`}
                    eventLabel={`${release.event.label} · ${release.event.currency}${
                      release.releaseDate ? ` · ${release.releaseDate} SAST` : ""
                    }`}
                  />
                )}
              </>
            )}
          </div>
        )}

        <DraggableBotPopup />
      </main>
      <FixedBottomNav />
    </div>
  );
}

function FundamentalsErrorFallback() {
  return (
    <div data-eamp-bg-host className="min-h-screen bg-[#0a0a0a] pb-28 text-white" style={{ fontFamily: "var(--app-font)" }}>
      <p className="pt-10 text-center text-[15px] font-black uppercase tracking-[0.28em] text-white/90">FUNDAMENTALS</p>
      <main className="mx-auto w-full max-w-md px-4">
        <p className="mt-6 rounded-2xl border border-white/10 bg-[#111] p-6 text-center text-[13px] text-amber-200">
          The event feed could not load. Check your connection and try again.
        </p>
      </main>
      <DraggableBotPopup />
      <FixedBottomNav />
    </div>
  );
}

export const Route = createFileRoute("/app/fundamentals")({
  ssr: false,
  validateSearch: (search: Record<string, unknown>): { event?: string } =>
    typeof search["event"] === "string" ? { event: search["event"] } : {},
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
      { title: "Fundamentals News Trading — EA Migrate" },
      {
        name: "description",
        content: "Read each economic release, then trade the side it fixes for every affected pair.",
      },
      { property: "og:title", content: "Fundamentals News Trading — EA Migrate" },
      {
        property: "og:description",
        content: "Read each economic release, then trade the side it fixes for every affected pair.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  errorComponent: FundamentalsErrorFallback,
  component: FundamentalsPage,
});
