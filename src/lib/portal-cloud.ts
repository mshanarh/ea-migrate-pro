/**
 * Portal cloud store — Vercel KV/Upstash through the `/api` routes.
 *
 * There is no Supabase in this module any more. Sign-in goes to
 * POST /api/signin, approval/payment/limit reads go to /api/mentor-status,
 * profile mirrors go to /api/account, and the admin console uses the same KV
 * endpoints. Nothing here reads VITE_SUPABASE_* variables.
 */
import type { Account, PaymentRecord, PortalStatus } from "@/lib/auth-store";

export type PublicAccount = Omit<Account, "password">;
export type AdminPatch = {
  status?: PortalStatus;
  licenseLimit?: number;
  licenses?: Account["licenses"];
  /** When true, `licenses` is the full replacement list — removals propagate. */
  replaceLicenses?: boolean;
};
export type SyncListResult = { enabled: boolean; accounts: PublicAccount[]; payments: PaymentRecord[] };

export const ACCOUNT_UNAVAILABLE = "Account service is temporarily unavailable — try again";
const WRONG_CREDENTIALS = "Wrong email or password. Try again.";

/** The KV-backed endpoints are always available on the deployed server. */
export function portalCloudConfigured(): boolean {
  return true;
}

const PORTAL_PAUSED_KEY = "eamp.portal.paused";

/** True when the account asked to stop waiting (persists across reloads). */
export function isPortalPaused(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(PORTAL_PAUSED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Pause or resume the live sync for this device. */
export function setPortalPaused(paused: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (paused) window.localStorage.setItem(PORTAL_PAUSED_KEY, "1");
    else window.localStorage.removeItem(PORTAL_PAUSED_KEY);
  } catch {
    /* private mode — the flag is a convenience, never a gate */
  }
}

function clean(email: string): string {
  return email.trim().toLowerCase();
}

/** The signed-in account's email — used as the x-admin-email header. */
function currentEmail(): string {
  if (typeof window === "undefined") return "";
  try {
    const raw = window.localStorage.getItem("eamp.store.v1");
    if (!raw) return "";
    const store = JSON.parse(raw) as {
      accounts?: Array<{ email?: string; id?: string }>;
      currentId?: string | null;
    };
    const account = (store.accounts ?? []).find((entry) => entry.id === store.currentId);
    return typeof account?.email === "string" ? clean(account.email) : "";
  } catch {
    return "";
  }
}

type ApiReply = Record<string, unknown> & { ok?: boolean; error?: string };

async function postJson(
  path: string,
  payload: Record<string, unknown>,
  opts: { admin?: boolean; timeoutMs?: number } = {},
): Promise<{ status: number; reply: ApiReply | null; networkError: boolean }> {
  const admin = opts.admin ? currentEmail() : "";
  try {
    const response = await fetch(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(admin ? { "x-admin-email": admin } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    const parsed = (await response.json().catch(() => null)) as ApiReply | null;
    return { status: response.status, reply: parsed, networkError: false };
  } catch {
    return { status: 0, reply: null, networkError: true };
  }
}

function publicAccountFromMentor(
  email: string,
  data: {
    firstName?: unknown;
    displayName?: unknown;
    username?: unknown;
    whatsapp?: unknown;
    status?: unknown;
    licenseLimit?: unknown;
    createdAt?: unknown;
    isPaid?: unknown;
    paidAt?: unknown;
    role?: unknown;
  },
): PublicAccount {
  const address = clean(email);
  const fallbackName = address.split("@")[0] || address;
  const status: PortalStatus =
    data.status === "approved" || data.status === "rejected" ? data.status : "pending";
  return {
    id: "kv-" + address,
    firstName: typeof data.firstName === "string" ? data.firstName : "",
    displayName:
      typeof data.displayName === "string" && data.displayName
        ? data.displayName
        : typeof data.username === "string" && data.username
          ? data.username
          : fallbackName,
    email: address,
    username:
      typeof data.username === "string" && data.username ? data.username : fallbackName,
    whatsapp: typeof data.whatsapp === "string" ? data.whatsapp : "",
    role: data.role === "admin" ? "admin" : "mentor",
    status,
    createdAt: typeof data.createdAt === "string" ? data.createdAt : "",
    licenseLimit:
      typeof data.licenseLimit === "number" && Number.isFinite(data.licenseLimit)
        ? data.licenseLimit
        : 0,
    licenses: [],
    eas: [],
  };
}

export type PortalSignInResult = {
  enabled: boolean;
  ok: boolean;
  account?: PublicAccount;
  error?: string;
  resetRequired?: boolean;
  unavailable?: boolean;
};

/**
 * Sign in through POST /api/signin only. The server verifies the password
 * against the KV registration record and returns the public account; a legacy
 * record with no password hash answers resetRequired, and a KV outage answers
 * the exact retry message — never "wrong password" or "unpaid".
 */
export async function portalSignIn(email: string, password: string): Promise<PortalSignInResult> {
  const address = clean(email);
  if (!address) return { enabled: true, ok: false, error: "Enter your email address." };
  const { status, reply, networkError } = await postJson(
    "/api/signin",
    { email: address, password },
    { timeoutMs: 20_000 },
  );
  if (networkError) {
    return { enabled: true, ok: false, unavailable: true, error: ACCOUNT_UNAVAILABLE };
  }
  if (!reply || typeof reply.ok !== "boolean") {
    return { enabled: true, ok: false, unavailable: true, error: ACCOUNT_UNAVAILABLE };
  }
  if (status >= 500) {
    return {
      enabled: true,
      ok: false,
      unavailable: true,
      error: reply.error ?? ACCOUNT_UNAVAILABLE,
    };
  }
  if (reply.ok === true && reply["account"] && typeof reply["account"] === "object") {
    return { enabled: true, ok: true, account: reply["account"] as PublicAccount };
  }
  return {
    enabled: true,
    ok: false,
    error: reply.error ?? WRONG_CREDENTIALS,
    ...(reply["resetRequired"] === true ? { resetRequired: true } : {}),
  };
}

/** The dashboard's approval/payment poll, straight from the KV record. */
export async function portalGetAccount(
  email: string,
): Promise<{ enabled: boolean; account: PublicAccount | null }> {
  const address = clean(email);
  if (!address) return { enabled: true, account: null };
  const { status, reply, networkError } = await postJson(
    "/api/mentor-status",
    { email: address },
    { timeoutMs: 12_000 },
  );
  if (networkError || status !== 200 || !reply || reply.ok !== true || reply["found"] !== true) {
    return { enabled: true, account: null };
  }
  return {
    enabled: true,
    account: publicAccountFromMentor(address, reply as Parameters<typeof publicAccountFromMentor>[1]),
  };
}

/** Assign (or fetch) this mentor's three-digit ID in KV. */
export async function portalEnsureMentorId(
  email: string,
): Promise<{ enabled: boolean; ok: boolean; mentorId?: string; error?: string }> {
  const address = clean(email);
  if (!address) return { enabled: true, ok: false, error: "email is required" };
  const { reply, networkError } = await postJson(
    "/api/account",
    { action: "ensure-mentor-id", email: address },
    { timeoutMs: 12_000 },
  );
  if (networkError || !reply) {
    return { enabled: true, ok: false, error: ACCOUNT_UNAVAILABLE };
  }
  if (reply.ok === true && typeof reply["mentorId"] === "string") {
    return { enabled: true, ok: true, mentorId: reply["mentorId"] };
  }
  return { enabled: true, ok: false, error: reply.error ?? "Mentor ID could not be assigned" };
}

/** Every KV registration, for the broadcast recipient list. */
export async function portalListAccounts(): Promise<SyncListResult> {
  const empty: SyncListResult = { enabled: true, accounts: [], payments: [] };
  const admin = currentEmail();
  try {
    const response = await fetch("/api/admin-users", {
      headers: { ...(admin ? { "x-admin-email": admin } : {}) },
      signal: AbortSignal.timeout(15_000),
    });
    const payload = (await response.json().catch(() => null)) as
      | { ok?: boolean; users?: Array<Record<string, unknown>> }
      | null;
    if (!response.ok || !payload || payload.ok !== true || !Array.isArray(payload.users)) return empty;
    const accounts: PublicAccount[] = [];
    const payments: PaymentRecord[] = [];
    for (const row of payload.users) {
      const address = clean(typeof row["email"] === "string" ? row["email"] : "");
      if (!address) continue;
      const isPaid = row["isPaid"] === true;
      const paidAt = typeof row["paidAt"] === "string" && row["paidAt"] ? row["paidAt"] : undefined;
      accounts.push(
        publicAccountFromMentor(address, {
          ...row,
          role: row["isAdmin"] === true ? "admin" : "mentor",
        }),
      );
      payments.push({
        email: address,
        paid: isPaid,
        ...(paidAt ? { paidAt } : {}),
      });
    }
    return { enabled: true, accounts, payments };
  } catch {
    return empty;
  }
}

/** Mirror profile fields into the KV registration record. */
export async function portalRegisterAccount(
  account: Account,
): Promise<{ enabled: boolean; ok: boolean; error?: string }> {
  const address = clean(account.email);
  if (!address) return { enabled: true, ok: false, error: "email is required" };
  const { reply, networkError } = await postJson("/api/account", {
    action: "mirror-account",
    email: address,
    firstName: account.firstName,
    displayName: account.displayName,
    username: account.username,
    whatsapp: account.whatsapp,
  });
  if (networkError || !reply) return { enabled: true, ok: false, error: ACCOUNT_UNAVAILABLE };
  if (reply.ok === true) return { enabled: true, ok: true };
  return { enabled: true, ok: false, error: reply.error ?? "The account could not be mirrored." };
}

async function adminApprove(
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; error?: string }> {
  const { reply, networkError } = await postJson("/api/admin-approve", payload, { admin: true });
  if (networkError || !reply) return { ok: false, error: ACCOUNT_UNAVAILABLE };
  return reply.ok === true ? { ok: true } : { ok: false, error: reply.error ?? "Action failed" };
}

/** Admin approval/limit update through /api/admin-approve (KV). */
export async function portalAdminUpdate(
  email: string,
  patch: AdminPatch,
): Promise<{ enabled: boolean; ok: boolean; error?: string }> {
  const address = clean(email);
  if (!address) return { enabled: true, ok: false, error: "email is required" };
  const results: Array<{ ok: boolean; error?: string }> = [];
  if (patch.status) {
    const action = patch.status === "approved" ? "approve" : patch.status === "rejected" ? "reject" : "pending";
    results.push(await adminApprove({ email: address, action }));
  }
  if (typeof patch.licenseLimit === "number") {
    results.push(await adminApprove({ email: address, action: "limit", limit: patch.licenseLimit }));
  }
  // Licences live in the KV licence store keyed by key code; there is no
  // per-account blob to replace here. Callers remove keys through /api/licenses.
  const failed = results.find((result) => !result.ok);
  return failed
    ? { enabled: true, ok: false, ...(failed.error ? { error: failed.error } : {}) }
    : { enabled: true, ok: true };
}

/** Admin payment flag through /api/admin-approve (KV). */
export async function portalSetPayment(
  email: string,
  paid: boolean,
): Promise<{ enabled: boolean; ok: boolean; error?: string }> {
  const address = clean(email);
  if (!address) return { enabled: true, ok: false, error: "email is required" };
  const result = await adminApprove({ email: address, action: paid ? "paid" : "unpaid" });
  return result.ok
    ? { enabled: true, ok: true }
    : { enabled: true, ok: false, ...(result.error ? { error: result.error } : {}) };
}

/** Delete one licence key from the KV licence store. */
export async function portalDeleteLicenseKey(
  key: string,
): Promise<{ enabled: boolean; ok: boolean; error?: string }> {
  const cleanKey = key.trim().toUpperCase();
  if (!cleanKey) return { enabled: true, ok: false, error: "Missing licence key" };
  const { reply, networkError } = await postJson("/api/licenses", { action: "remove", key: cleanKey });
  if (networkError || !reply) return { enabled: true, ok: false, error: ACCOUNT_UNAVAILABLE };
  return reply.ok === true
    ? { enabled: true, ok: true }
    : { enabled: true, ok: false, error: reply.error ?? "The licence key could not be removed." };
}

/** Issue one licence key into the KV licence store. */
export async function portalUpsertLicense(
  mentorEmail: string,
  license: Account["licenses"][number],
  eaMedia?: { image?: string; video?: string },
): Promise<{ enabled: boolean; ok: boolean; error?: string }> {
  const address = clean(mentorEmail);
  if (!address) return { enabled: true, ok: false, error: "mentorEmail is required" };
  const eaName = license.robotName || license.expertAdvisor || license.name || "Private EA";
  const payload: Record<string, unknown> = {
    action: "issue",
    key: license.key,
    mentorEmail: address,
    clientEmail: license.clientEmail ?? "",
    clientName: license.name ?? "",
    eaName,
    ...(license.eaId ? { eaId: license.eaId } : {}),
    expiry: license.expiry || license.plan || "Lifetime",
    ...(license.symbols ? { symbols: license.symbols } : {}),
    ...(eaMedia?.image || license.image ? { image: eaMedia?.image || license.image } : {}),
    ...(eaMedia?.video || license.video ? { video: eaMedia?.video || license.video } : {}),
  };
  const { reply, networkError } = await postJson("/api/licenses", payload, { timeoutMs: 20_000 });
  if (networkError || !reply) return { enabled: true, ok: false, error: ACCOUNT_UNAVAILABLE };
  return reply.ok === true
    ? { enabled: true, ok: true }
    : { enabled: true, ok: false, error: reply.error ?? "The licence key could not be saved." };
}

/**
 * Licences live in the KV licence store as individual keys. There is no
 * per-account licence array left to rewrite; deleting the key itself is done
 * by portalDeleteLicenseKey.
 */
export async function portalRemoveLicense(
  _mentorEmail: string,
  _licenseId: string,
): Promise<{ enabled: boolean; ok: boolean; error?: string }> {
  return { enabled: true, ok: true };
}
