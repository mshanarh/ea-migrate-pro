import { useSyncExternalStore } from "react";

/**
 * STANDBY MODE — the bot is running, but no strategy and no auto trades.
 *
 * A plain module-level flag (like bridge-priority / broker-connection) so the
 * Home screen, the theme buttons and any listener see the same state.
 */
let standby = false;
const listeners = new Set<() => void>();

export function setStandbyMode(value: boolean): void {
  if (standby === value) return;
  standby = value;
  for (const listener of listeners) listener();
}

export function isStandbyMode(): boolean {
  return standby;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useStandbyMode(): boolean {
  return useSyncExternalStore(subscribe, isStandbyMode, () => false);
}
