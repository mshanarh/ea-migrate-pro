/**
 * BROKER CONNECT STATE — shared by the Link Broker screen and the background
 * pollers. While a broker connect/login is running, pollers skip their tick
 * (/positions/list, /scalper/status, quotes) and resume when it finishes.
 * This is a plain module-level counter, like bridge-priority.ts.
 */
let connectDepth = 0;
const listeners = new Set<(connecting: boolean) => void>();

function notify(): void {
  const connecting = connectDepth > 0;
  for (const listener of listeners) listener(connecting);
}

/** Mark the start of a broker connect/login. Call the returned function when it ends. */
export function beginBrokerConnect(): () => void {
  connectDepth += 1;
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    connectDepth = Math.max(0, connectDepth - 1);
    notify();
  };
}

/** True while a broker connect/login is running. */
export function isBrokerConnecting(): boolean {
  return connectDepth > 0;
}

/** Wait until no broker connect is running, then continue. */
export function waitForBrokerConnect(): Promise<void> {
  if (connectDepth === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const listener = (connecting: boolean) => {
      if (connecting) return;
      listeners.delete(listener);
      resolve();
    };
    listeners.add(listener);
  });
}
