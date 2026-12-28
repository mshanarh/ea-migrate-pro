import { useAppState } from "@/lib/app-store";
import { useExecuteAllSignals } from "@/lib/strategy-settings";

/**
 * Strategy settings — one switch, saved per user, OFF by default.
 *
 * OFF: only Strong signals execute automatically.
 * ON: every displayed BUY/SELL executes — Strong with the full selected lot,
 *     Moderate with half (never below the broker minimum), Weak with the
 *     minimum broker lot and one position per signal.
 */
export function ExecuteAllSignalsToggle({ compact = false }: { compact?: boolean }) {
  const app = useAppState();
  const [enabled, setEnabled] = useExecuteAllSignals(app.email);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label="Execute all signals"
      onClick={() => setEnabled(!enabled)}
      className={`flex w-full items-center justify-between gap-3 border border-border bg-card text-left transition-colors ${
        compact ? "rounded-2xl px-3 py-2.5" : "rounded-2xl p-4"
      }`}
    >
      <span className="min-w-0">
        <span className="block text-[13px] font-black text-foreground">Execute all signals</span>
        <span className="mt-0.5 block text-[11px] leading-relaxed text-muted-foreground">
          {enabled
            ? "ON — Strong uses the full lot, Moderate half, Weak the minimum lot."
            : "OFF — only Strong signals execute. Turn ON to execute Moderate and Weak too."}
        </span>
      </span>
      <span
        aria-hidden
        className={`relative h-7 w-12 shrink-0 rounded-full border transition-colors ${
          enabled ? "border-primary bg-primary" : "border-border bg-muted"
        }`}
      >
        <span
          className={`absolute top-0.5 size-5 rounded-full bg-background shadow transition-all ${
            enabled ? "left-[26px]" : "left-1"
          }`}
        />
      </span>
    </button>
  );
}

export function StrategySettingsSection() {
  return (
    <div className="space-y-3">
      <ExecuteAllSignalsToggle />
    </div>
  );
}
