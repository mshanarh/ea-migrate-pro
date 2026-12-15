/**
 * /api/portal — the server half of the admin console and mentor portal.
 *
 * ACTIONS
 *   sendEmail      one transactional email through Mailjet
 *   listMessages   admin: broadcast history from KV (`eamp:messages`)
 *   recordMessage  admin: save one broadcast into the history
 *   deleteMessage  admin: remove one broadcast from the history
 *   saveEaVideo    store an EA demo video (base64 data URL) in KV
 *   loadEaVideo    read one stored EA demo video
 *   deleteEaVideo  remove one stored EA demo video
 *
 * All data lives in Vercel KV/Upstash; this endpoint no longer talks to
 * Supabase. Secrets (MAILJET_*, KV_REST_API_*) stay on the server.
 */
import { randomUUID } from "node:crypto";
import { sendMail } from "../../src/lib/mailjet.server.js";
import {
  adminFromRequest,
  isAdminEmail,
  kvCommand,
  normalizeEmail,
  parseBody,
  storeConfigured,
  type ApiRequest,
  type ApiResponse,
} from "./_registry.js";

type Action =
  | "sendEmail"
  | "listMessages"
  | "recordMessage"
  | "deleteMessage"
  | "saveEaVideo"
  | "loadEaVideo"
  | "deleteEaVideo";

const ACTIONS: Action[] = [
  "sendEmail",
  "listMessages",
  "recordMessage",
  "deleteMessage",
  "saveEaVideo",
  "loadEaVideo",
  "deleteEaVideo",
];

const MESSAGES_KEY = "eamp:messages";
const VIDEOS_KEY = "eamp:ea-videos";
const MAX_VIDEO_CHARS = 900_000;
const NOT_AUTHORISED = "Only an administrator can do that.";

type MessageRow = {
  id: string;
  body: string;
  recipients: unknown;
  sentAt: string;
  sender?: string;
  [key: string]: unknown;
};

/** Accept the admin header, or the legacy adminEmail body field. */
function adminEmailFor(request: ApiRequest, body: Record<string, unknown>): string | null {
  const fromHeader = adminFromRequest(request);
  if (fromHeader) return fromHeader;
  const fallback = normalizeEmail(body["adminEmail"]);
  return fallback && isAdminEmail(fallback) ? fallback : null;
}

async function listMessageRows(): Promise<MessageRow[]> {
  const raw = await kvCommand(["HVALS", MESSAGES_KEY]);
  const rows: MessageRow[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item !== "string") continue;
    try {
      const parsed = JSON.parse(item) as MessageRow;
      if (parsed && typeof parsed.id === "string") rows.push(parsed);
    } catch {
      /* skip a corrupted history entry */
    }
  }
  return rows.sort((a, b) => String(b.sentAt ?? "").localeCompare(String(a.sentAt ?? "")));
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  // Only POST. A GET here would be a link a browser could be lured into
  // following with a prefetch; no action should ever be reachable that way.
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    response.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }

  const body = parseBody(request);
  const action = String(body["action"] ?? "") as Action;
  if (!ACTIONS.includes(action)) {
    response.status(400).json({ ok: false, error: "Unknown action" });
    return;
  }

  /* ── sendEmail ─────────────────────────────────────────────────────── */
  if (action === "sendEmail") {
    const to = String(body["to"] ?? "").trim().toLowerCase();
    const subject = String(body["subject"] ?? "").trim();
    const html = String(body["html"] ?? "").trim();
    const text = String(body["text"] ?? "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      response.status(200).json({ ok: false, error: "Enter a valid email address." });
      return;
    }
    // A subject with no heading is how a notice arrives looking like spam, and
    // Mailjet refuses an empty subject outright — either way it must not send.
    if (!subject || !html) {
      response.status(200).json({ ok: false, error: "That email could not be built." });
      return;
    }
    response.status(200).json(await sendMail({ to, subject, html, text: text || subject }));
    return;
  }

  /* ── KV-backed admin/portal actions ────────────────────────────────── */
  if (!storeConfigured()) {
    response.status(503).json({ ok: false, error: "Account service is temporarily unavailable — try again" });
    return;
  }

  try {
    if (action === "listMessages") {
      const admin = adminEmailFor(request, body);
      if (!admin) {
        response.status(403).json({ ok: false, error: NOT_AUTHORISED });
        return;
      }
      response.status(200).json({ ok: true, messages: await listMessageRows() });
      return;
    }

    if (action === "recordMessage") {
      const admin = adminEmailFor(request, body);
      if (!admin) {
        response.status(403).json({ ok: false, error: NOT_AUTHORISED });
        return;
      }
      const text = String(body["body"] ?? body["message"] ?? "").trim();
      if (!text) {
        response.status(400).json({ ok: false, error: "Write a message before sending it." });
        return;
      }
      const id =
        typeof body["id"] === "string" && body["id"].trim()
          ? body["id"].trim()
          : randomUUID();
      const row: MessageRow = {
        id,
        body: text.slice(0, 5000),
        recipients: body["recipients"] ?? [],
        sentAt: typeof body["sentAt"] === "string" ? body["sentAt"] : new Date().toISOString(),
        sender: typeof body["sender"] === "string" && body["sender"].trim() ? body["sender"].trim() : admin,
      };
      await kvCommand(["HSET", MESSAGES_KEY, id, JSON.stringify(row)]);
      response.status(200).json({ ok: true, id, message: row });
      return;
    }

    if (action === "deleteMessage") {
      const id = String(body["id"] ?? "").trim();
      if (!id) {
        response.status(200).json({ ok: false, error: "Missing message id" });
        return;
      }
      const admin = adminEmailFor(request, body);
      if (!admin) {
        response.status(403).json({ ok: false, error: NOT_AUTHORISED });
        return;
      }
      const removed = await kvCommand(["HDEL", MESSAGES_KEY, id]);
      // Zero rows deleted is NOT success. The row is already gone, and reporting
      // otherwise leaves the admin staring at a button that "worked".
      if (Number(removed) === 0) {
        response.status(200).json({ ok: false, error: "That message no longer exists" });
        return;
      }
      response.status(200).json({ ok: true });
      return;
    }

    if (action === "saveEaVideo") {
      const videoId = String(body["videoId"] ?? "").trim();
      const dataUrl = typeof body["dataUrl"] === "string" ? body["dataUrl"] : "";
      if (!videoId) {
        response.status(400).json({ ok: false, error: "videoId is required" });
        return;
      }
      if (!dataUrl.startsWith("data:video/") && !dataUrl.startsWith("data:application/octet-stream")) {
        response.status(400).json({ ok: false, error: "That video could not be stored." });
        return;
      }
      if (dataUrl.length > MAX_VIDEO_CHARS) {
        response.status(413).json({ ok: false, error: "Video is too large to back up to the cloud" });
        return;
      }
      await kvCommand(["HSET", VIDEOS_KEY, videoId, dataUrl]);
      response.status(200).json({ ok: true });
      return;
    }

    if (action === "loadEaVideo") {
      const videoId = String(body["videoId"] ?? "").trim();
      if (!videoId) {
        response.status(400).json({ ok: false, error: "videoId is required" });
        return;
      }
      const raw = await kvCommand(["HGET", VIDEOS_KEY, videoId]);
      response.status(200).json({ ok: true, dataUrl: typeof raw === "string" && raw ? raw : null });
      return;
    }

    if (action === "deleteEaVideo") {
      const videoId = String(body["videoId"] ?? "").trim();
      if (!videoId) {
        response.status(400).json({ ok: false, error: "videoId is required" });
        return;
      }
      await kvCommand(["HDEL", VIDEOS_KEY, videoId]);
      response.status(200).json({ ok: true });
      return;
    }
  } catch (error) {
    console.error("[portal]", action, error);
    response.status(503).json({ ok: false, error: "Account service is temporarily unavailable — try again" });
  }
}
