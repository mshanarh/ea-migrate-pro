/**
 * THE BOT TERMINAL — one place for every line the floating bot log can show.
 *
 * No component builds wording on its own: producers report REAL events with
 * REAL values (the EA name, the broker/server, the selected symbols, the
 * measured strategy values, the broker's fill ticket or its exact refusal),
 * and this module turns them into terminal lines.
 *
 * Two event shapes feed the terminal:
 *   • `eamp:bot-log`        — a step that just happened (account check, candle
 *                             read, analysis done, signal, summary).
 *   • `eamp:execution-result` — the existing per-order bus; the popup turns a
 *                             confirmed fill / refusal into a line here.
 *
 * The terminal queue (TerminalQueue) is pure: lines arrive as fast as the
 * broker answers, the visual typing never delays trading, and when lines pile
 * up behind the cursor the typing speed increases so the terminal never falls
 * more than a few lines behind.
 */

export type BotLogKind = "info" | "ok" | "warn" | "error";

export type BotLogLine = { text: string; kind: BotLogKind };

/** One line on screen: the text shown so far and whether it finished typing. */
export type TerminalVisibleLine = { text: string; kind: BotLogKind; complete: boolean };

export const BOT_LOG_EVENT = "eamp:bot-log";

/** The control bus the popup uses to trigger the app's existing START / STOP actions. */
export const BOT_CONTROL_EVENT = "eamp:bot-control";
export type BotControlAction = "start" | "stop";

/** Push one existing bot control action (START or STOP). Never throws (SSR safe). */
export function emitBotControl(action: BotControlAction): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(BOT_CONTROL_EVENT, { detail: { action } }));
}

/**
 * EVERY UI LABEL the floating bot popup, the PiP canvas and the native bubble
 * show. No component writes its own words: labels live here, values come from
 * the live app state (EA name, app name, broker, symbols, counters).
 */
export const BOT_UI = {
  appNameFallback: "EA Migrate",
  eaNameFallback: "My EA",
  prompt: ">",
  cursor: "▋",
  status: { active: "ACTIVE", stopped: "STOPPED" },
  close: "Close bot popup",
  actions: { start: "START", live: "LIVE", scanner: "SCANNER" },
  controls: { stop: "STOP EA", script: "SCRIPT", live: "LIVE" },
  scannerPath: "/app/scanner",
  livePath: "/app/metatrader",
  terminal: {
    title: (appName: string): string => `${appName} TERMINAL`,
    running: "EA RUNNING",
    stopped: "EA STOPPED",
  },
  pip: {
    running: "EA RUNNING",
    stopped: "EA STOPPED",
  },
  labels: {
    bubble: (eaName: string): string => `${eaName} — open bot terminal`,
    popup: (eaName: string): string => `${eaName} bot terminal`,
    image: (eaName: string): string => eaName,
  },
  toasts: {
    pipStarted: "Floating over apps — open MetaTrader, the bot stays on top.",
    pipUnsupported: "Floating over apps needs Android Chrome — the popup stays in-app here.",
    pipBlocked: "Picture-in-Picture was blocked — try again or keep the app open.",
    overlayTitle: "The bot needs permission to float over other apps",
    overlayDescription: 'Allow "Display over other apps" for EA Migrate — then start the bot again.',
    overlayAction: "Allow",
  },
} as const;

/** The terminal keeps only the newest lines. */
export const TERMINAL_MAX_LINES = 50;
/** Typing speed for one character with no backlog. */
export const TYPE_MS_PER_CHAR = 24;
/** Faster typing when lines are waiting behind the cursor. */
export const TYPE_MS_PER_CHAR_FAST = 5;
/** Backlog size above which typing speeds up. */
export const TYPE_BACKLOG_FAST = 2;

const text = (value: unknown, fallback = "-"): string => {
  if (typeof value === "string") return value.trim() || fallback;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
};

const numberText = (value: unknown, fallback = "-"): string => {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return fallback;
};

const seconds = (ms: number): string => {
  const value = Number.isFinite(ms) && ms >= 0 ? ms / 1000 : 0;
  return `${value.toFixed(2)}s`;
};

/**
 * EVERY line template. Fill with real values only — a value that did not
 * happen is never passed here.
 */
export const BOT_MESSAGES = {
  accountChecking: (): string => "Checking account connection…",
  accountConnected: (v: { broker?: string; login?: string | number; server?: string }): string => {
    const parts = [text(v.broker, ""), v.login ? `#${text(v.login)}` : "", text(v.server, "")].filter(Boolean);
    return `Account connected${parts.length ? ` — ${parts.join(" · ")}` : ""}`;
  },
  accountFailed: (v: { reason: string }): string => `Account check failed — ${text(v.reason, "unknown error")}`,
  watchingSymbols: (v: { symbols: string[] }): string => `Watching ${v.symbols.join(", ")}`,
  watchingSymbol: (v: { symbol: string }): string => `Watching ${text(v.symbol)}`,
  readingCandles: (v: { symbol: string; timeframe: string }): string =>
    `Reading ${text(v.symbol)} ${text(v.timeframe)} candles from broker…`,
  candlesFailed: (v: { symbol: string; reason: string }): string =>
    `Could not read ${text(v.symbol)} candles — ${text(v.reason, "bridge did not answer")}`,
  analysisDone: (v: { symbol: string; ms: number }): string =>
    `${text(v.symbol)} analysis done in ${seconds(v.ms)}`,
  signal: (v: { symbol: string; side: string; strength: string }): string =>
    `Signal — ${text(v.symbol)} ${text(v.side)} · ${text(v.strength)} strength`,
  noSignal: (v: { symbol: string; reason: string }): string =>
    `${text(v.symbol)} — no trade: ${text(v.reason, "no confirmed setup")}`,
  waitingForSignal: (v: { symbol?: string; reason?: string } = {}): string => {
    const parts = [v.symbol ? text(v.symbol) : "", v.reason ? text(v.reason) : ""].filter(Boolean);
    return `Waiting for signal${parts.length ? ` — ${parts.join(" · ")}` : ""}`;
  },
  noLivePrice: (v: { symbol: string; reason?: string }): string =>
    `No live price for ${text(v.symbol)}${v.reason ? ` — ${text(v.reason)}` : ""}`,
  failure: (v: { symbol: string; reason: string }): string =>
    `${text(v.symbol)} — ${text(v.reason, "request failed")}`,
  executing: (v: { symbol: string; side: string; lot: string | number; trades: number }): string =>
    `Sending ${v.trades} trade${v.trades === 1 ? "" : "s"} — ${text(v.symbol)} ${text(v.side)} · ${numberText(v.lot)} lot`,
  orderOpened: (v: {
    index: number;
    total: number;
    symbol: string;
    side: string;
    lot: string | number;
    entry: string | number;
    stopLoss: string | number;
    takeProfit: string | number;
    ticket?: string;
  }): string =>
    `Trade ${v.index} of ${v.total} opened — ${text(v.side)} ${numberText(v.lot)} ${text(v.symbol)} @ ${numberText(v.entry)}` +
    ` · SL ${numberText(v.stopLoss)} · TP ${numberText(v.takeProfit)}` +
    (v.ticket ? ` · MT5 ticket #${v.ticket}` : ""),
  orderFailed: (v: { index: number; total: number; symbol: string; reason: string }): string =>
    `Trade ${v.index} of ${v.total} failed — ${text(v.symbol)}: ${text(v.reason, "order failed")}`,
  orderBlocked: (v: { index: number; total: number; symbol: string; reason: string }): string =>
    `Trade ${v.index} of ${v.total} blocked — ${text(v.symbol)}: ${text(v.reason, "risk guard")}`,
  summary: (v: { opened: number; total: number; reason?: string | null }): string =>
    `Opened ${v.opened} of ${v.total}${v.reason ? ` — ${text(v.reason)}` : ""}`,
  terminalTitle: (appName?: string): string =>
    BOT_UI.terminal.title((appName ?? "").trim() || BOT_UI.appNameFallback),
} as const;

/** Push one line on the terminal bus. Never throws (SSR safe). */
export function emitBotLog(kind: BotLogKind, line: string): void {
  if (typeof window === "undefined") return;
  const value = line.trim();
  if (!value) return;
  window.dispatchEvent(new CustomEvent(BOT_LOG_EVENT, { detail: { kind, text: value, at: Date.now() } }));
}

/** The broker/server label for the account the device is linked to. */
export function accountLabel(mt: { broker?: string; company?: string; server?: string; loginId?: string } | null | undefined): {
  broker?: string;
  login?: string;
  server?: string;
} {
  if (!mt) return {};
  const broker = (mt.company || mt.broker || "").trim();
  return {
    ...(broker ? { broker } : {}),
    ...(mt.loginId ? { login: mt.loginId } : {}),
    ...(mt.server ? { server: mt.server } : {}),
  };
}

/**
 * Turn an `eamp:execution-result` payload into a terminal line, or null when
 * the event is chatter that is not a step (connecting/stale/waiting notices).
 */
export function lineForExecutionResult(detail: unknown): BotLogLine | null {
  if (!detail || typeof detail !== "object") return null;
  const d = detail as Record<string, unknown>;
  const message = typeof d["message"] === "string" ? d["message"].trim() : "";
  const event = typeof d["event"] === "string" ? d["event"].trim() : "";
  const both = `${message} ${event}`.trim();
  if (!both) return null;

  const executed = /TRADE (\d+)\/(\d+)\s+EXECUTED/i.exec(both);
  const ok = d["ok"] === true || /EXECUTED/i.test(both);
  if (executed && ok) {
    const ticket = d["orderId"];
    return {
      kind: "ok",
      text: BOT_MESSAGES.orderOpened({
        index: Number(executed[1]),
        total: Number(executed[2]),
        symbol: text(d["symbol"]),
        side: text(d["side"]),
        lot: numberText(d["lotSize"]),
        entry: numberText(d["entry"]),
        stopLoss: numberText(d["stopLoss"]),
        takeProfit: numberText(d["takeProfit"]),
        ...(ticket ? { ticket: text(ticket) } : {}),
      }),
    };
  }

  // Refusals and connection chatter would only buzz the phone for something
  // that never happened — suppress those.
  if (/REFUSED|CONNECTING|STALE|NO TRADE|WAITING FOR CONFIRMATION/i.test(both)) return null;

  const failed = /failed|refused|rejected|error|blocked/i.test(both) || d["ok"] === false;
  const kind: BotLogKind = failed ? (/blocked/i.test(both) ? "warn" : "error") : "info";
  return { kind, text: both };
}

/**
 * THE TERMINAL LINE QUEUE — pure, no DOM.
 *
 * Push real lines as they happen. `step(now)` reveals characters over time:
 *   • one line types out at a time, the newest line shows a cursor;
 *   • older lines stay complete above it;
 *   • when lines wait behind the typing line, speed rises so the terminal
 *     stays close to the newest real event;
 *   • only the last TERMINAL_MAX_LINES lines are kept.
 */
export class TerminalQueue {
  private revealed: TerminalVisibleLine[] = [];
  private waiting: BotLogLine[] = [];
  private current: { text: string; kind: BotLogKind; typed: number } | null = null;
  private nextAt = 0;
  private reduced: boolean;

  constructor(options: { reducedMotion?: boolean } = {}) {
    this.reduced = options.reducedMotion === true;
  }

  /** Same content, lines shown instantly (prefers-reduced-motion). */
  setReducedMotion(reduced: boolean): void {
    this.reduced = reduced;
    if (reduced) this.drain();
  }

  /** Queue one line. Never blocks; trading never waits for the typing. */
  push(line: BotLogLine): void {
    const clean = { text: line.text.trim(), kind: line.kind };
    if (!clean.text) return;
    if (this.reduced) {
      this.commit(clean);
      return;
    }
    this.waiting.push(clean);
  }

  /** Reveal everything immediately. */
  drain(): void {
    while (this.waiting.length > 0) {
      const next = this.waiting.shift()!;
      this.commit(next);
    }
    if (this.current) {
      this.commit({ text: this.current.text, kind: this.current.kind });
      this.current = null;
    }
  }

  /** Clear every line (a new run starts). */
  reset(): void {
    this.revealed = [];
    this.waiting = [];
    this.current = null;
    this.nextAt = 0;
  }

  /** How many lines (not counting the typing one) wait behind the cursor. */
  get backlog(): number {
    return this.waiting.length;
  }

  /** True while something is still typing or waiting. */
  get busy(): boolean {
    return this.current !== null || this.waiting.length > 0;
  }

  /**
   * Advance the typing to `now` (ms, any monotonic clock).
   * Returns true when the visible text changed and a redraw is needed.
   */
  step(now: number): boolean {
    if (this.reduced) {
      if (!this.busy) return false;
      this.drain();
      return true;
    }
    let changed = false;
    if (this.current === null) {
      if (this.waiting.length === 0) return false;
      this.startNext(now);
      changed = true;
    }
    // Reveal every character whose time has come — a late timer catches up.
    while (this.current !== null && now >= this.nextAt) {
      const speed = this.speed();
      this.current.typed += 1;
      this.nextAt += speed;
      changed = true;
      if (this.current.typed >= this.current.text.length) {
        this.commit({ text: this.current.text, kind: this.current.kind });
        this.current = null;
        if (this.waiting.length > 0) this.startNext(this.nextAt);
      }
    }
    return changed;
  }

  /** What to draw: complete lines above, the typing line last, newest at bottom. */
  visible(): TerminalVisibleLine[] {
    const lines = this.reduced ? this.revealed.map((line) => ({ ...line })) : this.revealed.map((line) => ({ ...line }));
    if (!this.reduced && this.current) {
      const shown = this.current.text.slice(0, this.current.typed);
      lines.push({ text: shown, kind: this.current.kind, complete: false });
    }
    return lines;
  }

  /** True when the last visible line is still typing. */
  get typing(): boolean {
    return !this.reduced && this.current !== null;
  }

  private speed(): number {
    return this.waiting.length >= TYPE_BACKLOG_FAST ? TYPE_MS_PER_CHAR_FAST : TYPE_MS_PER_CHAR;
  }

  private startNext(now: number): void {
    const next = this.waiting.shift();
    if (!next) return;
    this.current = { text: next.text, kind: next.kind, typed: 0 };
    // The first character appears after one typing interval, not instantly.
    this.nextAt = now + this.speed();
  }

  private commit(line: BotLogLine): void {
    this.revealed.push({ text: line.text, kind: line.kind, complete: true });
    while (this.revealed.length > TERMINAL_MAX_LINES) this.revealed.shift();
  }
}

/** Scroll metrics of the terminal panel. */
export type ScrollMetrics = { scrollTop: number; scrollHeight: number; clientHeight: number };

/** Distance from the bottom under which the terminal counts as "following". */
export const SCROLL_STICK_PX = 24;

/** True when the view is at (or very near) the bottom. */
export function isNearBottom(m: ScrollMetrics): boolean {
  return m.scrollHeight - m.scrollTop - m.clientHeight <= SCROLL_STICK_PX;
}

/**
 * Where to put the scroll offset after a new line: follow the newest line
 * while the user has not scrolled up; stay put once they scrolled away.
 */
export function scrollAfterAppend(m: ScrollMetrics, follow: boolean): number {
  if (!follow) return m.scrollTop;
  return Math.max(0, m.scrollHeight - m.clientHeight);
}
