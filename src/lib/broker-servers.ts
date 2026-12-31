/**
 * REAL BROKER SERVERS FOR THE CONNECT PAGE.
 *
 * The bridge answers `GET /brokers/servers` with the servers that actually
 * exist on the trading VPS: folder names in MT5's `bases` folder plus names in
 * `allowed_servers.txt`. This list is the dropdown. BROKER_SERVERS below is
 * ONLY a fallback for when the bridge cannot be reached.
 *
 * No guessed server names: a new broker appears here automatically as soon as
 * its server is in MT5's bases folder or in allowed_servers.txt.
 */
import { BRIDGE_KEY, getBridgeUrl } from "@/lib/bridge-client";

/** Fallback only (bridge unreachable). Real servers come from /brokers/servers. */
export const BROKER_SERVERS: Record<string, string[]> = {
  Exness: ["Exness-MT5Real9", "Exness-MT5Real10", "Exness-MT5Trial9", "Exness-MT5Trial10"],
  Headway: ["Headway-Demo"],
  JustMarkets: ["JustMarkets-Demo"],
  "RCG Markets": ["RCGMarkets-Real"],
  XM: ["XMGlobal-MT5 2", "XMGlobal-MT5 5", "XMGlobal-MT5 6", "XMGlobal-MT5 10", "XMGlobal-MT5 13", "XMGlobal-MT5 19"],
};

/** Flat fallback list used only when the bridge cannot be reached. */
export const FALLBACK_SERVERS: string[] = Object.values(BROKER_SERVERS).flat();

/** Shown when the client enters a server that is not on the trading VPS. */
export const SERVER_NOT_AVAILABLE_MESSAGE =
  "This broker server is not available on our trading server yet. Contact admin to add it.";

export type ServerGroup = { broker: string; servers: string[] };

/** Group servers by broker name: the text before the first "-". */
export function groupServersByBroker(servers: readonly string[]): ServerGroup[] {
  const groups: ServerGroup[] = [];
  const byKey = new Map<string, ServerGroup>();
  for (const raw of servers) {
    const name = (raw ?? "").trim();
    if (!name) continue;
    const broker = name.includes("-") ? (name.split("-")[0]?.trim() || name) : name;
    const key = broker.toLowerCase();
    let group = byKey.get(key);
    if (!group) {
      group = { broker, servers: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    if (!group.servers.some((item) => item.toLowerCase() === name.toLowerCase())) {
      group.servers.push(name);
    }
  }
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return groups
    .sort((a, b) => collator.compare(a.broker, b.broker))
    .map((group) => ({ broker: group.broker, servers: [...group.servers].sort((a, b) => collator.compare(a, b)) }));
}

/** Case-insensitive, trimmed match against the allowed list. Returns the canonical spelling. */
export function findAllowedServer(server: string, allowed: readonly string[]): string | null {
  const wanted = (server ?? "").trim().toLowerCase();
  if (!wanted) return null;
  for (const name of allowed) {
    if (name.trim().toLowerCase() === wanted) return name.trim();
  }
  // Tolerate spacing, punctuation and case differences (e.g. "XM Global 10"
  // → "XMGlobal-MT5 10") so a typed variant still resolves to the real name.
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wantedNorm = normalize(wanted);
  if (wantedNorm) {
    const candidates = allowed.filter((name) => normalize(name.trim()) === wantedNorm);
    if (candidates.length === 1) return candidates[0]!.trim();
  }
  return null;
}

/**
 * Load the real server list from the bridge: `GET /brokers/servers`.
 * Returns null when the bridge cannot be reached (caller uses the fallback).
 */
export async function loadBridgeServers(timeoutMs = 15_000): Promise<string[] | null> {
  try {
    const response = await fetch(`${getBridgeUrl()}/brokers/servers`, {
      method: "GET",
      cache: "no-store",
      headers: { accept: "application/json", "x-bridge-key": BRIDGE_KEY },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const payload = (await response.json().catch(() => null)) as { servers?: unknown } | null;
    if (!payload || !Array.isArray(payload.servers)) return null;
    const out: string[] = [];
    for (const value of payload.servers) {
      if (typeof value !== "string") continue;
      const name = value.trim();
      if (!name) continue;
      if (out.some((item) => item.toLowerCase() === name.toLowerCase())) continue;
      out.push(name);
    }
    return out;
  } catch {
    return null;
  }
}
