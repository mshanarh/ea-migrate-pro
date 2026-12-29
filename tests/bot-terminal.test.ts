import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BOT_LOG_EVENT,
  BOT_MESSAGES,
  TERMINAL_MAX_LINES,
  TYPE_MS_PER_CHAR,
  TYPE_MS_PER_CHAR_FAST,
  TerminalQueue,
  isNearBottom,
  scrollAfterAppend,
  type BotLogLine,
} from "@/lib/bot-terminal";
import { executeAnalysedSignal } from "@/lib/auto-trade";

afterEach(() => {
  vi.unstubAllGlobals();
});

const line = (text: string, kind: BotLogLine["kind"] = "info"): BotLogLine => ({ text, kind });

describe("TerminalQueue — live terminal typing", () => {
  it("keeps lines in the order they arrived", () => {
    const queue = new TerminalQueue();
    queue.push(line("first", "info"));
    queue.push(line("second", "ok"));
    queue.push(line("third", "error"));

    // Nothing is complete yet.
    let now = 0;
    queue.step(now);
    // Run the clock until everything is revealed.
    for (let i = 0; i < 500; i += 1) {
      now += 10;
      queue.step(now);
    }

    const visible = queue.visible();
    expect(visible.map((entry) => entry.text)).toEqual(["first", "second", "third"]);
    expect(visible.map((entry) => entry.kind)).toEqual(["info", "ok", "error"]);
    expect(visible.every((entry) => entry.complete)).toBe(true);
  });

  it("types the newest line one character at a time", () => {
    const queue = new TerminalQueue();
    queue.push(line("ABCDE", "ok"));
    queue.step(0);
    expect(queue.visible()[0]?.text).toBe("");
    expect(queue.visible()[0]?.complete).toBe(false);

    queue.step(TYPE_MS_PER_CHAR * 2);
    expect(queue.visible()[0]?.text).toBe("AB");
    expect(queue.visible()[0]?.complete).toBe(false);

    queue.step(TYPE_MS_PER_CHAR * 5);
    expect(queue.visible()[0]?.text).toBe("ABCDE");
    expect(queue.visible()[0]?.complete).toBe(true);
  });

  it("speeds up when lines wait behind the typing line", () => {
    const queue = new TerminalQueue();
    queue.push(line("one", "info"));
    queue.push(line("two", "info"));
    queue.push(line("three", "info"));
    queue.push(line("four", "info"));
    queue.step(0);
    queue.push(line("x".repeat(10), "info"));

    // With a backlog the next characters arrive much faster than TYPE_MS_PER_CHAR.
    queue.step(TYPE_MS_PER_CHAR_FAST * 3);
    expect(queue.visible()[0]?.text.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps only the newest lines (50)", () => {
    const queue = new TerminalQueue({ reducedMotion: true });
    for (let i = 0; i < TERMINAL_MAX_LINES + 12; i += 1) queue.push(line(`line ${i}`));
    const visible = queue.visible();
    expect(visible).toHaveLength(TERMINAL_MAX_LINES);
    expect(visible[0]?.text).toBe("line 12");
    expect(visible.at(-1)?.text).toBe(`line ${TERMINAL_MAX_LINES + 11}`);
  });

  it("shows everything instantly with prefers-reduced-motion", () => {
    const queue = new TerminalQueue({ reducedMotion: true });
    queue.push(line("instant one", "info"));
    queue.push(line("instant two", "ok"));
    expect(queue.visible().map((entry) => entry.text)).toEqual(["instant one", "instant two"]);
    expect(queue.busy).toBe(false);
  });
});

describe("terminal auto-scroll", () => {
  const atBottom = { scrollTop: 800, scrollHeight: 1000, clientHeight: 200 };
  const scrolledUp = { scrollTop: 120, scrollHeight: 1000, clientHeight: 200 };

  it("counts a view near the bottom as following", () => {
    expect(isNearBottom(atBottom)).toBe(true);
    expect(isNearBottom(scrolledUp)).toBe(false);
  });

  it("follows the newest line while following, and stays put when scrolled up", () => {
    // New line arrives → scrollHeight grows to 1040.
    const grown = { scrollTop: 800, scrollHeight: 1040, clientHeight: 200 };
    expect(scrollAfterAppend(grown, true)).toBe(840);
    // The user scrolled up: their position must not jump.
    expect(scrollAfterAppend({ ...scrolledUp, scrollHeight: 1040 }, false)).toBe(120);
  });
});

describe("3-trade batch → three separate opened lines in order", () => {
  it("reports each confirmed order before the next one is sent", async () => {
    const opened: string[] = [];
    const orderRequests: number[] = [];
    let ticket = 700;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        if (target.endsWith("/symbol/price")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              symbol: "XAUUSDm",
              bid: 2000,
              ask: 2000.5,
              digits: 2,
              point: 0.01,
              stops_level: 0,
            }),
          } as unknown as Response;
        }
        if (target.endsWith("/account/verify")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              account: { balance: 10000, equity: 10000, margin_free: 10000, leverage: 100 },
            }),
          } as unknown as Response;
        }
        if (target.endsWith("/trade/execute")) {
          orderRequests.push(orderRequests.length + 1);
          // Every order is answered only when its event was already written.
          opened.push(
            String(
              (window as unknown as { __botLines?: string[] }).__botLines?.length ?? 0,
            ),
          );
          ticket += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({ retcode: 10009, order: ticket, price: 2000.5 }),
          } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
      }),
    );

    const lines: BotLogLine[] = [];
    (window as unknown as { __botLines?: string[] }).__botLines = [];
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<BotLogLine>).detail;
      lines.push(detail);
      (window as unknown as { __botLines?: string[] }).__botLines!.push(detail.text);
    };
    window.addEventListener(BOT_LOG_EVENT, listener);
    try {
      const reply = await executeAnalysedSignal({
        credentials: { login: 12345, password: "secret", server: "Exness-MT5Real8" },
        symbol: "XAUUSDm",
        direction: "BUY",
        lotSize: 0.01,
        trades: 3,
        stopLoss: 1990,
        takeProfit: 2020,
        comment: "Test EA",
      });
      expect(reply.orders.map((order) => order.status)).toEqual(["executed", "executed", "executed"]);
    } finally {
      window.removeEventListener(BOT_LOG_EVENT, listener);
    }

    const openedLines = lines.filter((entry) => entry.text.includes(" opened — "));
    expect(openedLines).toHaveLength(3);
    expect(openedLines[0]?.text).toBe(
      BOT_MESSAGES.orderOpened({
        index: 1,
        total: 3,
        symbol: "XAUUSDm",
        side: "BUY",
        lot: 0.01,
        entry: 2000.5,
        stopLoss: 1990,
        takeProfit: 2020,
        ticket: "701",
      }),
    );
    expect(openedLines[1]?.text).toContain("Trade 2 of 3 opened");
    expect(openedLines[2]?.text).toContain("Trade 3 of 3 opened");
    expect(openedLines[2]?.text).toContain("ticket #703");
    expect(openedLines.every((entry) => entry.kind === "ok")).toBe(true);

    // The next order is requested only after the previous line was written.
    expect(orderRequests).toHaveLength(3);
    expect(opened).toEqual(["1", "2", "3"]);

    const summary = lines.at(-1);
    expect(summary?.text).toBe(BOT_MESSAGES.summary({ opened: 3, total: 3, reason: null }));
  });
});

describe("no hardcoded colours in the popup files", () => {
  const files = ["src/components/app/DraggableBotPopup.tsx", "src/lib/bot-terminal.ts"];
  for (const file of files) {
    it(`${file} uses theme tokens / CSS variables only`, () => {
      const source = readFileSync(resolve(process.cwd(), file), "utf8");
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toMatch(/\brgba?\s*\(/i);
    });
  }
});
