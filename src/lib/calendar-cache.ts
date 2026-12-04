/**
 * ONE CALENDAR, ONE CACHE, TWO SCREENS.
 *
 * Fundamentals paints this week's releases from a cached copy on the device,
 * then refreshes it. Home's news pill reads the very same copy, so opening the
 * app never starts a second calendar request — and a feed failure simply hides
 * the pill instead of holding up Home.
 */
import type { CalendarEvent, CalendarReply } from "./news.server";

export const CALENDAR_CACHE_KEY = "eamp.calendar.week.v1";

/** Every calendar request is bounded — never an endless spinner. */
export const CALENDAR_TIMEOUT_MS = 8_000;

export type CachedCalendar = { events: CalendarEvent[]; fetchedAt: number };

export function readCachedCalendar(): CachedCalendar | null {
  try {
    const raw = window.localStorage.getItem(CALENDAR_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedCalendar> | null;
    if (!parsed || !Array.isArray(parsed.events) || parsed.events.length === 0) return null;
    return { events: parsed.events, fetchedAt: Number(parsed.fetchedAt) || 0 };
  } catch {
    // Blocked or malformed storage is simply no cache.
    return null;
  }
}

export function writeCachedCalendar(events: CalendarEvent[], fetchedAt: number): void {
  try {
    window.localStorage.setItem(CALENDAR_CACHE_KEY, JSON.stringify({ events, fetchedAt }));
  } catch {
    /* storage full or blocked — the live reply still drives the screen */
  }
}

/**
 * FROM /api/calendar — NOT A SERVER FUNCTION.
 *
 * The deployed app is a static client site plus the single /api gateway
 * function; TanStack server functions are not served there. /api/calendar is a
 * route this deployment really serves.
 */
export async function fetchCalendar(force = false): Promise<CalendarReply> {
  const response = await fetch("/api/calendar", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ force }),
    signal: AbortSignal.timeout(CALENDAR_TIMEOUT_MS),
  });
  const reply = (await response.json()) as CalendarReply;
  if (!response.ok || !reply.ok || reply.events.length === 0) {
    throw new Error("the calendar feed returned no releases");
  }
  return reply;
}
