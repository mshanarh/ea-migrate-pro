import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { X } from "lucide-react";
import { readCachedCalendar, writeCachedCalendar, fetchCalendar } from "@/lib/calendar-cache";
import type { CalendarEvent } from "@/lib/news.server";
import {
  currencyFlag,
  directionFlippedForSymbol,
  eventForEntry,
  fullEventName,
  PHASE_BADGE,
  resolveRelease,
  sastDayKey,
  sideForSymbol,
  toNumber,
} from "@/lib/news-events";
import { allSymbolsForEvent } from "@/lib/event-symbols";

/**
 * THE HIGH-IMPACT NEWS PILL.
 *
 * Shows the NEXT high-impact release of the SAST day: flag, full event name and
 * release time. Tapping it opens Fundamentals with that event selected.
 *
 * It reads the SAME cached calendar Fundamentals paints from, so it never adds
 * a slow request and never blocks Home; a failed feed simply hides the pill.
 * Closing one event hides it for that event for the rest of the day.
 */

/** Dismissed event ids for one SAST day. */
function dismissKey(day: string): string {
  return `eamp.newsPill.dismissed.${day}`;
}

function readDismissed(day: string): string[] {
  try {
    const raw = window.localStorage.getItem(dismissKey(day));
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function writeDismissed(day: string, ids: string[]): void {
  try {
    window.localStorage.setItem(dismissKey(day), JSON.stringify(ids));
  } catch {
    /* storage blocked — the pill is still dismissible for this render */
  }
}

function timeSast(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("en-GB", {
    timeZone: "Africa/Johannesburg",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function todayHighImpact(events: CalendarEvent[], day: string): CalendarEvent[] {
  return events
    .filter((event) => event.impact.toLowerCase() === "high" && sastDayKey(new Date(event.date)) === day)
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
}

export function HighImpactNewsPill() {
  const navigate = useNavigate();
  const [events, setEvents] = useState<CalendarEvent[]>(() => readCachedCalendar()?.events ?? []);
  const [expanded, setExpanded] = useState(false);
  const day = useMemo(() => sastDayKey(), []);
  const [dismissed, setDismissed] = useState<string[]>(() => readDismissed(day));

  // The cached week paints immediately; the fresh copy replaces it silently.
  useEffect(() => {
    void fetchCalendar(false)
      .then((reply) => {
        setEvents(reply.events);
        writeCachedCalendar(reply.events, reply.fetchedAt ?? Date.now());
      })
      .catch(() => {
        /* feed down — keep whatever the cache had, or stay hidden */
      });
  }, []);

  const today = useMemo(() => todayHighImpact(events, day), [events, day]);
  const visible = useMemo(() => today.filter((event) => !dismissed.includes(event.id)), [today, dismissed]);
  const now = Date.now();

  // The next upcoming release of the day; once the day's releases are done,
  // the most recent one (shown as Released with Actual vs Forecast).
  const next = useMemo(() => {
    const upcoming = visible.find((event) => new Date(event.date).getTime() >= now);
    return upcoming ?? visible[visible.length - 1] ?? null;
  }, [visible, now]);
  const others = useMemo(() => visible.filter((event) => event.id !== next?.id), [visible, next]);

  if (!next) return null;

  const released = toNumber(next.actual) !== null && new Date(next.date).getTime() < now;
  const minutesAway = Math.round((new Date(next.date).getTime() - now) / 60_000);
  const soon = !released && minutesAway >= 0 && minutesAway <= 30;
  const target = eventForEntry(next);
  // THE DIRECTION BEFORE AND AFTER THE RELEASE. The same release read and the
  // same pair mapping as the Fundamentals page, so the pill and the page agree.
  const release = target ? resolveRelease(target, events) : null;
  const directionStrength = release?.strength ?? null;
  const symbols = release ? allSymbolsForEvent(release.event.currency, []) : [];
  const flippedSymbols =
    release && release.phase === "confirmed"
      ? symbols.filter((symbol) => directionFlippedForSymbol(release, symbol))
      : [];

  const open = () => {
    void navigate({
      to: "/app/fundamentals",
      ...(target ? { search: { event: target.id } } : {}),
    });
  };

  const dismiss = (event: CalendarEvent) => {
    const ids = [...new Set([...dismissed, event.id])];
    setDismissed(ids);
    writeDismissed(day, ids);
  };

  return (
    <div className="mb-1 w-full px-1">
      <div
        className={`rounded-2xl border border-[var(--if-border,rgba(127,127,127,0.25))] bg-[var(--if-surface,rgba(127,127,127,0.12))] py-1.5 pl-3 pr-1.5 ${
          soon ? "animate-pulse" : ""
        }`}
      >
        <div className="flex items-center gap-2">
        <button type="button" onClick={open} className="flex min-w-0 flex-1 items-center gap-2 text-left">
          <span className="shrink-0 text-[15px] leading-none" aria-hidden>
            {currencyFlag(next.currency)}
          </span>
          <span className="shrink-0 rounded-full border border-[var(--if-border,rgba(127,127,127,0.3))] px-1.5 py-0.5 text-[8px] font-black uppercase tracking-[0.12em] text-[var(--if-muted,rgba(127,127,127,0.9))]">
            High impact news
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[11px] font-bold text-[var(--if-text,currentColor)]">
              {fullEventName(next.title)}
            </span>
            <span className="block truncate text-[9px] font-semibold uppercase tracking-[0.1em] text-[var(--if-muted,rgba(127,127,127,0.9))]">
              {released
                ? `Released · Actual ${next.actual || "—"} vs Forecast ${next.forecast || "—"}`
                : `${timeSast(next.date)} SAST${soon ? ` · in ${Math.max(0, minutesAway)}m` : ""}`}
            </span>
          </span>
        </button>
        {others.length > 0 && (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="shrink-0 rounded-full px-1.5 py-1 text-[9px] font-black text-[var(--if-muted,rgba(127,127,127,0.9))]"
            aria-expanded={expanded}
          >
            +{others.length} more
          </button>
        )}
        <button
          type="button"
          onClick={() => dismiss(next)}
          aria-label="Hide this news alert"
          className="flex size-6 shrink-0 items-center justify-center rounded-full text-[var(--if-muted,rgba(127,127,127,0.9))]"
        >
          <X className="size-3.5" />
        </button>
        </div>

        {release?.phase && directionStrength && (
          <div className="mt-1.5 border-t border-[var(--if-border,rgba(127,127,127,0.25))] pt-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="rounded-full border border-[var(--if-border,rgba(127,127,127,0.3))] px-1.5 py-0.5 text-[8px] font-black uppercase tracking-[0.12em] text-[var(--if-text,currentColor)]">
                {PHASE_BADGE[release.phase]}
              </span>
              <span className="text-[9px] font-black uppercase tracking-[0.12em] text-[var(--if-muted,rgba(127,127,127,0.9))]">
                {release.event.currency} {directionStrength}
              </span>
            </div>
            <div className="mt-1 flex gap-1 overflow-x-auto pb-0.5">
              {symbols.map((symbol) => {
                const side = sideForSymbol(symbol, release.event.currency, directionStrength);
                if (!side) return null;
                return (
                  <span
                    key={symbol}
                    className="shrink-0 rounded-full border border-[var(--if-border,rgba(127,127,127,0.25))] px-1.5 py-0.5 text-[9px] font-bold text-[var(--if-text,currentColor)]"
                  >
                    {symbol} {side}
                  </span>
                );
              })}
            </div>
            {flippedSymbols.length > 0 && (
              <p className="mt-1 text-[9px] font-bold text-[var(--if-muted,rgba(127,127,127,0.95))]">
                Direction flipped on release: {flippedSymbols.join(", ")}
              </p>
            )}
          </div>
        )}
      </div>

      {expanded && others.length > 0 && (
        <div className="mt-1 space-y-1 rounded-2xl border border-[var(--if-border,rgba(127,127,127,0.25))] bg-[var(--if-surface,rgba(127,127,127,0.12))] p-1.5">
          {others.map((event) => {
            const eventTarget = eventForEntry(event);
            const done = toNumber(event.actual) !== null && new Date(event.date).getTime() < now;
            return (
              <button
                key={event.id}
                type="button"
                onClick={() => {
                  void navigate({
                    to: "/app/fundamentals",
                    ...(eventTarget ? { search: { event: eventTarget.id } } : {}),
                  });
                }}
                className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left"
              >
                <span className="shrink-0 text-[13px]" aria-hidden>
                  {currencyFlag(event.currency)}
                </span>
                <span className="min-w-0 flex-1 truncate text-[11px] font-bold text-[var(--if-text,currentColor)]">
                  {fullEventName(event.title)}
                </span>
                <span className="shrink-0 text-[9px] font-bold text-[var(--if-muted,rgba(127,127,127,0.9))]">
                  {done ? "Released" : `${timeSast(event.date)} SAST`}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default HighImpactNewsPill;
