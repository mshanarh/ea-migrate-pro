/**
 * POST /api/notifications — { email } → the last 50 trade notifications for
 * that inbox, read from KV (`eamp:trades:<email>`, written by /api/trade-notify
 * newest-first and capped at 50). No Supabase fallback: the project is gone.
 */
import {
  kvCommand,
  normalizeEmail,
  parseBody,
  storeConfigured,
  type ApiRequest,
  type ApiResponse,
} from "./_registry.js";

type Row = {
  id?: string;
  email?: string | null;
  symbol?: string | null;
  action?: string | null;
  volume?: number | null;
  price?: number | null;
  profit?: number | null;
  time?: string | null;
};

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    response.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }
  const body = parseBody(request);
  const email = normalizeEmail(body["email"]);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    response.status(400).json({ ok: false, error: "A valid email is required" });
    return;
  }
  if (!storeConfigured()) {
    response.status(503).json({ ok: false, error: "Notifications are unavailable right now" });
    return;
  }
  try {
    const raw = await kvCommand(["LRANGE", `eamp:trades:${email}`, "0", "49"]);
    const rows: Row[] = [];
    for (const item of Array.isArray(raw) ? raw : []) {
      try {
        rows.push(JSON.parse(String(item)) as Row);
      } catch {
        /* skip a corrupted entry */
      }
    }
    response.status(200).json({ ok: true, store: "kv", notifications: rows });
  } catch (error) {
    console.error("[notifications]", error);
    response.status(503).json({ ok: false, error: "Notifications are unavailable right now" });
  }
}
