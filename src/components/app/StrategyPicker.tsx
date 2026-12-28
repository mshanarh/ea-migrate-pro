import { useEffect } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { BotStrategy } from "@/lib/execution-state";
import { ExecuteAllSignalsToggle } from "./StrategySettingsSection";

/** The four strategies the START chooser offers, in display order. */
export const STRATEGY_CHOICES: ReadonlyArray<{
  strategy: BotStrategy;
  title: string;
  body: string;
}> = [
  {
    strategy: "breakout",
    title: "Breakout Strategy",
    body: "Trades range breaks — detects key support/resistance levels over the last 20 candles and enters when momentum pushes outside the range.",
  },
  {
    strategy: "swing",
    title: "Swing Strategy",
    body: "Wider trend swings — catches extended multi-hour moves with wider 2.5× ATR stops and high risk-to-reward targets.",
  },
  {
    strategy: "scalper",
    title: "Scalper Strategy",
    body: "Rapid execution — quick momentum entries, tight stop loss, and fast profit taking.",
  },
  {
    strategy: "trend",
    title: "Trend Following",
    body: "Trend continuation — enters in the direction of dominant structural flow.",
  },
];

type StrategyPickerProps = {
  open: boolean;
  robotName?: string | undefined;
  selected: BotStrategy;
  onSelect: (strategy: BotStrategy) => void;
  /** The round X — starts Standby with no strategy and no auto trades. */
  onStandby: () => void;
  /** Backdrop tap / Escape — closes only; starts nothing. */
  onClose: () => void;
};

/**
 * START strategy chooser — a centred, rounded card in the middle of the screen.
 *
 * Rendered in a portal on document.body with the highest z-index, so it sits
 * above the bottom navigation, floating popups and background particles on
 * every theme and wallpaper. Colours come only from the existing theme tokens.
 */
export function StrategyPicker({
  open,
  robotName,
  selected,
  onSelect,
  onStandby,
  onClose,
}: StrategyPickerProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  if (!open || typeof document === "undefined") return null;

  const surface = "var(--if-surface, var(--card))";
  const border = "var(--if-border, var(--border))";
  const text = "var(--if-text, var(--foreground))";
  const muted = "var(--if-muted, var(--muted-foreground))";
  const well = "var(--if-well, var(--muted))";

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="strategy-picker-title"
      className="eamp-strategy-backdrop fixed inset-0 z-[2147483640] flex items-center justify-center overflow-hidden bg-background/80 px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] backdrop-blur-sm"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="eamp-strategy-card relative flex max-h-[80vh] w-[90vw] max-w-[420px] flex-col overflow-hidden rounded-[28px] border"
        style={{
          background: surface,
          borderColor: border,
          color: text,
          boxShadow: "0 24px 64px color-mix(in srgb, var(--background) 70%, transparent)",
        }}
      >
        <div
          className="shrink-0 px-5 pt-5 pb-3"
          style={{ borderBottom: `1px solid ${border}` }}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2
                id="strategy-picker-title"
                className="text-[17px] font-black leading-tight tracking-tight"
                style={{ color: text }}
              >
                Select Trading Strategy
              </h2>
              {robotName && (
                <p className="mt-1 truncate text-[11px] font-bold" style={{ color: muted }}>
                  {robotName}
                </p>
              )}
            </div>
            <button
              type="button"
              aria-label="Close and start in standby"
              onClick={onStandby}
              className="flex size-9 shrink-0 items-center justify-center rounded-full border transition-transform active:scale-95"
              style={{ background: well, borderColor: border, color: text }}
            >
              <X className="size-4" />
            </button>
          </div>
          <p className="mt-2 text-[12px] leading-relaxed" style={{ color: muted }}>
            Choose a strategy. Your last choice is remembered. Tap X to start in Standby — no auto trades.
          </p>
        </div>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-4">
          <ExecuteAllSignalsToggle compact />
          {STRATEGY_CHOICES.map((option) => {
            const isSelected = selected === option.strategy;
            return (
              <button
                key={option.strategy}
                type="button"
                onClick={() => onSelect(option.strategy)}
                className={`w-full rounded-2xl border p-4 text-left transition-transform active:scale-[0.99] ${
                  isSelected ? "border-2 border-primary" : ""
                }`}
                style={{
                  background: isSelected
                    ? "color-mix(in srgb, var(--primary) 14%, transparent)"
                    : well,
                  borderColor: isSelected ? "var(--primary)" : border,
                  color: text,
                }}
              >
                <span className="block text-[13px] font-black">{option.title}</span>
                <span className="mt-0.5 block text-[11px] leading-relaxed" style={{ color: muted }}>
                  {option.body}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}
