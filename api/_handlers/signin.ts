/**
 * POST /api/signin — verify a mentor account against the KV registration store.
 *
 * Body: { email, password }
 * - Unknown email or wrong password: ok:false, "Wrong email or password. Try again."
 * - Legacy account with no passwordHash/passwordSalt: ok:false, resetRequired:true,
 *   "Please reset your password".
 * - KV outage: HTTP 503 with ok:false, unavailable:true and the exact retry
 *   message. It is never answered as unpaid, rejected or wrong password.
 * Success returns only the public account fields — never passwordHash/passwordSalt.
 */
import {
  getRegistration,
  isAdminEmail,
  normalizeEmail,
  parseBody,
  storeConfigured,
  verifyPassword,
  type ApiRequest,
  type ApiResponse,
  type Registration,
} from "./_registry.js";

export const ACCOUNT_UNAVAILABLE = "Account service is temporarily unavailable — try again";
const WRONG_CREDENTIALS = "Wrong email or password. Try again.";
const RESET_REQUIRED = "Please reset your password";

function publicAccount(record: Registration) {
  const fallbackName = record.email.split("@")[0] || record.email;
  const role = isAdminEmail(record.email) || record.isAdmin === true ? "admin" : "mentor";
  const status =
    record.status === "approved" || record.status === "rejected" ? record.status : "pending";
  return {
    id: "kv-" + record.email,
    email: record.email,
    firstName: record.firstName ?? "",
    displayName: record.displayName || record.username || fallbackName,
    username: record.username || fallbackName,
    whatsapp: record.whatsapp ?? "",
    role,
    status,
    createdAt: record.createdAt ?? "",
    licenseLimit: typeof record.licenseLimit === "number" ? record.licenseLimit : 0,
    isPaid: record.isPaid === true,
    paidAt: record.paidAt ?? null,
    licenses: [],
    eas: [],
  };
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    response.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }

  const body = parseBody(request);
  const email = normalizeEmail(body["email"]);
  const password = typeof body["password"] === "string" ? body["password"] : "";

  if (!storeConfigured()) {
    response.status(503).json({ ok: false, unavailable: true, error: ACCOUNT_UNAVAILABLE });
    return;
  }
  if (!email || !password) {
    response.status(200).json({ ok: false, error: WRONG_CREDENTIALS });
    return;
  }

  try {
    const record = await getRegistration(email);
    if (!record) {
      response.status(200).json({ ok: false, error: WRONG_CREDENTIALS });
      return;
    }
    const verdict = verifyPassword(password, record.passwordHash, record.passwordSalt);
    if (verdict === "legacy") {
      response.status(200).json({ ok: false, resetRequired: true, error: RESET_REQUIRED });
      return;
    }
    if (verdict !== "ok") {
      response.status(200).json({ ok: false, error: WRONG_CREDENTIALS });
      return;
    }
    response.status(200).json({ ok: true, account: publicAccount(record) });
  } catch (error) {
    console.error("[signin]", error);
    response.status(503).json({ ok: false, unavailable: true, error: ACCOUNT_UNAVAILABLE });
  }
}
