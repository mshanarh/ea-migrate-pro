import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BOT_CONTROL_EVENT, BOT_LOG_EVENT, BOT_MESSAGES, BOT_UI, type BotControlAction } from "@/lib/bot-terminal";

const mocks = vi.hoisted(() => ({
  state: null as unknown,
  navigate: vi.fn(),
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    message: vi.fn(),
  }),
  callNative: vi.fn(() => false),
}));

vi.mock("@/lib/app-store", () => ({
  useAppState: () => mocks.state,
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/lib/native-bridge", () => ({
  callNative: mocks.callNative,
  hasNativeBridge: () => false,
  queryNative: () => null,
  toNativeImage: async (source: string) => source,
}));
vi.mock("@/lib/bot-notify", () => ({
  notifyExecutionResult: vi.fn(),
}));

import { DraggableBotPopup } from "@/components/app/DraggableBotPopup";

const makeState = (running: boolean) => ({
  email: "trader@example.com",
  activeRobotId: "robot-1",
  robots: [
    {
      id: "robot-1",
      name: "Gold Sniper EA",
      key: "KEY-1",
      symbols: ["XAUUSDm"],
      pairs: [{ symbol: "XAUUSDm", lotSize: "0.01", maxTrades: "3" }],
      image: "/logo.png",
      running,
    },
  ],
  mt: {
    platform: "MT5",
    broker: "Exness",
    server: "Exness-MT5Real8",
    accountType: "live",
    loginId: "12345",
  },
  settings: {
    background: "Neon Grid",
    backgroundEnabled: true,
    interfaceStyle: "crimson_navigator",
    font: "Inter",
    accent: 60,
    accentColor: "#FF3B3B",
    brandName: "EA Migrate",
    lotSize: "0.01",
  },
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.state = makeState(true);
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
});

async function openPopup() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(DraggableBotPopup));
  });
  await act(async () => {
    window.triggerExecutionToast?.("Gold Sniper EA");
  });
  const card = container.querySelector('[data-testid="bot-popup-card"]');
  expect(card).not.toBeNull();
  return card as HTMLElement;
}

describe("bot popup layout", () => {
  it("renders all six sections with the real running state and central labels", async () => {
    const card = await openPopup();

    expect(card.className).toContain("rounded-[28px]");
    expect(card.className).toContain("max-w-[420px]");
    expect(card.querySelector('[data-testid="bot-popup-header"]')).not.toBeNull();
    expect(card.querySelector('[data-testid="bot-popup-banner"]')).not.toBeNull();
    expect(card.querySelector('[data-testid="bot-popup-actions"]')).not.toBeNull();
    expect(card.querySelector('[data-testid="bot-popup-controls"]')).not.toBeNull();
    expect(card.querySelector('[data-testid="bot-popup-terminal"]')).not.toBeNull();

    // Header: real state pill + round close button.
    expect(card.querySelector('[data-testid="bot-popup-status"]')?.textContent).toContain(BOT_UI.status.active);
    expect(card.querySelector(`button[aria-label="${BOT_UI.close}"]`)).not.toBeNull();

    // Banner: EA name in the banner.
    expect(card.querySelector('[data-testid="bot-popup-banner"] h2')?.textContent).toBe("GOLD SNIPER EA");

    // Action row: three equal pill buttons with the app's labels.
    const actionLabels = Array.from(
      card.querySelectorAll('[data-testid="bot-popup-actions"] button'),
    ).map((button) => button.textContent?.trim());
    expect(actionLabels).toEqual([BOT_UI.actions.start, BOT_UI.actions.live, BOT_UI.actions.scanner]);

    // Control row: Stop EA / Script / Live.
    const controlLabels = Array.from(
      card.querySelectorAll('[data-testid="bot-popup-controls"] button'),
    ).map((button) => button.textContent?.trim());
    expect(controlLabels).toEqual([BOT_UI.controls.stop, BOT_UI.controls.script, BOT_UI.controls.live]);

    // Terminal: app name title + real running status.
    const terminal = card.querySelector('[data-testid="bot-popup-terminal"]');
    expect(terminal?.textContent).toContain(BOT_MESSAGES.terminalTitle("EA Migrate"));
    expect(card.querySelector('[data-testid="bot-terminal-status"]')?.textContent).toContain(
      BOT_UI.terminal.running,
    );
  });

  it("shows the stopped state when the robot is not running", async () => {
    mocks.state = makeState(false);
    const card = await openPopup();
    expect(card.querySelector('[data-testid="bot-popup-status"]')?.textContent).toContain(BOT_UI.status.stopped);
    expect(card.querySelector('[data-testid="bot-terminal-status"]')?.textContent).toContain(
      BOT_UI.terminal.stopped,
    );
  });

  it("wires the existing control bus and scanner/live navigation", async () => {
    const card = await openPopup();
    const controls = card.querySelectorAll<HTMLButtonElement>('[data-testid="bot-popup-controls"] button');
    const actions = card.querySelectorAll<HTMLButtonElement>('[data-testid="bot-popup-actions"] button');

    const controlEvents: BotControlAction[] = [];
    const listener = (event: Event) => {
      controlEvents.push((event as CustomEvent<{ action: BotControlAction }>).detail.action);
    };
    window.addEventListener(BOT_CONTROL_EVENT, listener);
    try {
      await act(async () => {
        controls[0]?.click();
      });
    } finally {
      window.removeEventListener(BOT_CONTROL_EVENT, listener);
    }
    expect(controlEvents).toEqual(["stop"]);

    await act(async () => {
      actions[2]?.click();
    });
    expect(mocks.navigate).toHaveBeenCalledWith({ to: BOT_UI.scannerPath });
  });
});

describe("terminal lines in the popup", () => {
  it("shows lines in the order they arrived", async () => {
    const card = await openPopup();
    const log = card.querySelector('[data-testid="bot-terminal-log"]') as HTMLElement;

    await act(async () => {
      for (const [kind, text] of [
        ["info", "Account connected — Exness"],
        ["ok", "Gold Sniper EA analysis done in 1.25s"],
        ["error", "No live price for XAUUSDm"],
      ] as const) {
        window.dispatchEvent(new CustomEvent(BOT_LOG_EVENT, { detail: { kind, text } }));
      }
    });

    const rows = Array.from(log.querySelectorAll('[data-testid="bot-terminal-line"]')).map((row) =>
      (row.textContent ?? "").trim(),
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("Account connected — Exness");
    expect(rows[1]).toContain("Gold Sniper EA analysis done in 1.25s");
    expect(rows[2]).toContain("No live price for XAUUSDm");
  });

  it("shows three separate confirmation lines for three trades, in order", async () => {
    const card = await openPopup();
    const log = card.querySelector('[data-testid="bot-terminal-log"]') as HTMLElement;

    const results = [1, 2, 3].map((index) => ({
      ok: true,
      status: "executed",
      message: `TRADE ${index}/3 EXECUTED`,
      symbol: "XAUUSDm",
      side: "BUY",
      lotSize: 0.01,
      entry: 2000.5,
      stopLoss: 1990,
      takeProfit: 2020,
      orderId: String(700 + index),
      index,
      total: 3,
    }));

    await act(async () => {
      for (const detail of results) {
        window.dispatchEvent(new CustomEvent("eamp:execution-result", { detail }));
      }
      window.dispatchEvent(
        new CustomEvent(BOT_LOG_EVENT, {
          detail: { kind: "ok", text: BOT_MESSAGES.summary({ opened: 3, total: 3, reason: null }) },
        }),
      );
    });

    const rows = Array.from(log.querySelectorAll('[data-testid="bot-terminal-line"]')).map((row) =>
      (row.textContent ?? "").trim(),
    );
    const opened = rows.filter((row) => row.includes(" opened — "));
    expect(opened).toHaveLength(3);
    expect(opened[0]).toContain(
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
    expect(opened[1]).toContain("Trade 2 of 3 opened");
    expect(opened[1]).toContain("MT5 ticket #702");
    expect(opened[2]).toContain("Trade 3 of 3 opened");
    expect(opened[2]).toContain("MT5 ticket #703");
    expect(log.textContent?.indexOf("Trade 1 of 3 opened")).toBeLessThan(
      log.textContent?.indexOf("Trade 2 of 3 opened") ?? -1,
    );
    expect(log.textContent?.indexOf("Trade 2 of 3 opened")).toBeLessThan(
      log.textContent?.indexOf("Trade 3 of 3 opened") ?? -1,
    );
    expect(rows.at(-1)).toContain(BOT_MESSAGES.summary({ opened: 3, total: 3, reason: null }));
  });
});

describe("no hardcoded colours in the popup component", () => {
  it("uses theme tokens / CSS variables only", () => {
    const source = readFileSync(resolve(process.cwd(), "src/components/app/DraggableBotPopup.tsx"), "utf8");
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(source).not.toMatch(/\b(?:rgb|hsl)a?\s*\(/i);
    expect(source).not.toMatch(
      /\b(?:bg|text|border|from|via|to|ring|shadow|fill|stroke)-(?:black|white|slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/,
    );
  });
});
