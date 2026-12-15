/**
 * POST /api/password-reset — the six-digit OTP Forgot password flow.
 *
 * Actions:
 *   request { email }            → mail a six-digit code; stored in KV for 10 min
 *   reset   { email, code, password } → verify the code, save the new PBKDF2
 *                                hash/salt into the same KV registration record.
 *                                Approval, payment, licence limit and device
 *                                fields are preserved untouched.
 * A KV read/write failure answers 503 "Account service is temporarily
 * unavailable — try again" and is never treated as a wrong code.
 */
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { sendMail } from "../../src/lib/mailjet.server.js";
import {
  getRegistration,
  hashPassword,
  kvCommand,
  normalizeEmail,
  parseBody,
  saveRegistration,
  storeConfigured,
  type ApiRequest,
  type ApiResponse,
} from "./_registry.js";

const ACCOUNT_UNAVAILABLE = "Account service is temporarily unavailable — try again";
const RESET_PREFIX = "eamp:pwreset:";
const RESET_TTL_SECONDS = 600;
const RESEND_COOLDOWN_MS = 30_000;

type ResetRecord = { hash: string; expiresAt: number; sentAt: number };

function codeHash(email: string, code: string): string {
  return createHash("sha256").update(`${email}:${code}`).digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function resetKey(email: string): string {
  return `${RESET_PREFIX}${email}`;
}

async function readReset(email: string): Promise<ResetRecord | null> {
  const raw = await kvCommand(["GET", resetKey(email)]);
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as ResetRecord;
    if (typeof parsed.hash !== "string" || typeof parsed.expiresAt !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    response.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }

  const body = parseBody(request);
  const action = body["action"];
  const email = normalizeEmail(body["email"]);
  if (action !== "request" && action !== "reset") {
    response.status(400).json({ ok: false, error: "Unknown action" });
    return;
  }
  if (!email) {
    response.status(400).json({ ok: false, error: "Enter your email address." });
    return;
  }
  if (!storeConfigured()) {
    response.status(503).json({ ok: false, unavailable: true, error: ACCOUNT_UNAVAILABLE });
    return;
  }

  if (action === "request") {
    try {
      const record = await getRegistration(email);
      if (!record) {
        response.status(200).json({ ok: false, error: "No account was found with that email address." });
        return;
      }
      const existing = await readReset(email);
      if (existing && Date.now() - existing.sentAt < RESEND_COOLDOWN_MS) {
        response.status(200).json({ ok: false, error: "Please wait before requesting another code." });
        return;
      }
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      const now = Date.now();
      const stored: ResetRecord = {
        hash: codeHash(email, code),
        expiresAt: now + RESET_TTL_SECONDS * 1000,
        sentAt: now,
      };
      await kvCommand(["SET", resetKey(email), JSON.stringify(stored), "EX", RESET_TTL_SECONDS]);
      const mail = await sendMail({
        to: email,
        toName: record.firstName || record.displayName || email,
        subject: "Your EA Migrate password reset code",
        html: `<p>Your EA Migrate password reset code is:</p><p style="font-size:24px;font-weight:bold;letter-spacing:0.2em;">${code}</p><p>This code expires in 10 minutes. If you did not ask for it, ignore this email.</p>`,
        text: `Your EA Migrate password reset code is ${code}. It expires in 10 minutes.`,
      });
      if (!mail.ok) {
        response.status(200).json({ ok: false, error: mail.error ?? "The email service could not send the code." });
        return;
      }
      response.status(200).json({ ok: true, message: "We sent a six-digit code to your email." });
    } catch (error) {
      console.error("[password-reset:request]", error);
      response.status(503).json({ ok: false, unavailable: true, error: ACCOUNT_UNAVAILABLE });
    }
    return;
  }

  const code = typeof body["code"] === "string" ? body["code"].trim() : "";
  const password = typeof body["password"] === "string" ? body["password"] : "";
  if (!/^\d{6}$/.test(code)) {
    response.status(200).json({ ok: false, error: "Enter the six-digit code from your email." });
    return;
  }
  if (password.length < 8) {
    response.status(200).json({ ok: false, error: "Your new password must be at least 8 characters." });
    return;
  }

  try {
    const record = await getRegistration(email);
    if (!record) {
      response.status(200).json({ ok: false, error: "No account was found with that email address." });
      return;
    }
    const stored = await readReset(email);
    if (!stored || stored.expiresAt <= Date.now()) {
      response.status(200).json({ ok: false, error: "The code has expired. Request a new code." });
      return;
    }
    if (!sameHash(stored.hash, codeHash(email, code))) {
      response.status(200).json({ ok: false, error: "That code is not right. Check your email and try again." });
      return;
    }
    const { hash, salt } = hashPassword(password);
    // Spread the existing record so approval, payment, limit and device fields
    // stay exactly as they were; only the password changes.
    await saveRegistration({ ...record, email: record.email, passwordHash: hash, passwordSalt: salt });
    await kvCommand(["DEL", resetKey(email)]);
    response.status(200).json({ ok: true });
  } catch (error) {
    console.error("[password-reset:reset]", error);
    response.status(503).json({ ok: false, unavailable: true, error: ACCOUNT_UNAVAILABLE });
  }
}
