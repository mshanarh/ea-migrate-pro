/**
 * Admin console data layer — KV-backed through the `/api` routes.
 *
 * Registrations, approvals, payment flags and licence limits live in the KV
 * registration store. Broadcast history lives in KV via /api/portal, and
 * licence counts come from the KV licence store. No Supabase table is read or
 * written here.
 */
import { countLicensesInKv } from "@/lib/license-cloud";

export type ApprovalStatus = "pending" | "approved" | "rejected";
export type ReviewStatus = ApprovalStatus | "app";

export type AdminUser = {
  email: string;
  createdAt: string;
  name: string | null;
  usedApp: boolean;
  status: ReviewStatus;
  isPaid: boolean;
  isAdmin: boolean;
  licenseLimit: number;
  keysUsed: number;
  paidAt: string | null;
  deviceBound: boolean;
  deviceIds: string[];
  deviceSlots: number;
  reactivationEnabled: boolean;
};

export type AdminMessage = {
  id: string;
  body: string;
  sentAt: string;
  recipients: number;
  sender: string;
};

export type AdminSnapshot = {
  users: AdminUser[];
  messages: AdminMessage[];
  ok: boolean;
  error?: string;
};

export type AdminWriteResult = { ok: boolean; error?: string; needsAttention?: boolean };

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function timestamp(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function epochFallback(): string {
  return new Date(0).toISOString();
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

let adminActor = "";
/** The signed-in admin's email — sent to the /api admin endpoints. */
export function setAdminActor(email: string) {
  adminActor = email.trim().toLowerCase();
}

type ApiUser = {
  email: string;
  firstName?: string;
  displayName?: string;
  username?: string;
  createdAt?: string;
  status?: string;
  isPaid?: boolean;
  paidAt?: string | null;
  licenseLimit?: number;
  isAdmin?: boolean;
  deviceId?: string | null;
  deviceIds?: string[];
  deviceSlots?: number;
  reactivationEnabled?: boolean;
  selfReactivationAllowed?: boolean;
  selfReactivationSlots?: number;
};

export type PaidReactivationMentor = {
  email: string;
  selfReactivationAllowed: boolean;
  selfReactivationSlots: number;
};

async function adminApi<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", "x-admin-email": adminActor, ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(15_000),
  });
  const payload = (await response.json().catch(() => ({ ok: false, error: `Request failed (${response.status})` }))) as T & {
    ok?: boolean;
    error?: string;
  };
  if (!response.ok && payload.ok !== false) throw new Error(`Request failed (${response.status})`);
  return payload;
}

/** Broadcast history from KV via /api/portal. */
async function loadMessages(): Promise<AdminMessage[]> {
  try {
    const reply = await adminApi<{ ok: boolean; messages?: Array<Record<string, unknown>>; error?: string }>(
      "/api/portal",
      { method: "POST", body: JSON.stringify({ action: "listMessages" }) },
    );
    if (!reply.ok) return [];
    const messages: AdminMessage[] = [];
    for (const row of reply.messages ?? []) {
      const body = text(row["body"]);
      if (!body) continue;
      messages.push({
        id: text(row["id"]),
        body,
        sentAt: timestamp(row["sentAt"], new Date().toISOString()),
        recipients: Number.isFinite(Number(row["recipients"])) ? Number(row["recipients"]) : 0,
        sender: text(row["sender"], "admin"),
      });
    }
    return messages;
  } catch {
    return [];
  }
}

export async function loadAdminSnapshot(): Promise<AdminSnapshot> {
  const [usersReply, messages] = await Promise.all([
    adminApi<{ ok: boolean; users?: ApiUser[]; error?: string }>("/api/admin-users").catch((error: unknown) => ({
      ok: false,
      users: [] as ApiUser[],
      error: error instanceof Error ? error.message : "Could not reach the server",
    })),
    loadMessages(),
  ]);
  const users: AdminUser[] = (usersReply.users ?? []).map((row) => {
    const status = row.status === "approved" || row.status === "rejected" ? row.status : "pending";
    const name =
      text(row.displayName).trim() || text(row.firstName).trim() || text(row.username).trim() || null;
    const rawIds = Array.isArray(row.deviceIds) ? row.deviceIds : [];
    const deviceIds = rawIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    if (deviceIds.length === 0 && typeof row.deviceId === "string" && row.deviceId.trim()) {
      deviceIds.push(row.deviceId.trim());
    }
    return {
      email: normalizeEmail(row.email),
      createdAt: timestamp(row.createdAt, epochFallback()),
      name,
      usedApp: false,
      status,
      isPaid: Boolean(row.isPaid),
      isAdmin: row.isAdmin === true,
      licenseLimit: Number(row.licenseLimit ?? 0) || 0,
      keysUsed: 0,
      paidAt: row.paidAt ?? null,
      deviceBound: deviceIds.length > 0,
      deviceIds,
      deviceSlots: Math.max(1, Number(row.deviceSlots ?? 1) || 1, deviceIds.length),
      reactivationEnabled: row.reactivationEnabled === true,
    };
  });
  if (!usersReply.ok) {
    return { users, messages, ok: false, error: usersReply.error ?? "Could not load registrations" };
  }
  return { users, messages, ok: true };
}

async function adminAction(
  email: string,
  action: string,
  extra: Record<string, unknown> = {},
): Promise<AdminWriteResult> {
  const clean = normalizeEmail(email);
  if (!clean) return { ok: false, error: "Missing email" };
  try {
    const reply = await adminApi<{ ok: boolean; error?: string }>("/api/admin-approve", {
      method: "POST",
      body: JSON.stringify({ email: clean, action, ...extra }),
    });
    return reply.ok ? { ok: true } : { ok: false, error: reply.error ?? "Action failed" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Action failed" };
  }
}

/** APPROVE / REJECT / PENDING — approval only, never touches payment. */
export async function setUserApproval(email: string, status: ApprovalStatus): Promise<AdminWriteResult> {
  return adminAction(email, status === "approved" ? "approve" : status === "rejected" ? "reject" : "pending");
}

/** Maximum license keys this user may create/use. */
export async function setUserLicenseLimit(email: string, limit: number): Promise<AdminWriteResult> {
  return adminAction(email, "limit", { limit });
}

/** Mark paid / unpaid — the authoritative payment flag in KV. */
export async function setUserPaid(email: string, paid: boolean): Promise<AdminWriteResult> {
  return adminAction(email, paid ? "paid" : "unpaid");
}

/** Delete one broadcast from the KV history via /api/portal. */
export async function deleteBroadcast(id: string, adminEmail?: string): Promise<AdminWriteResult> {
  const clean = id.trim();
  if (!clean) return { ok: false, error: "Missing message id" };
  try {
    const reply = await adminApi<{ ok: boolean; error?: string }>("/api/portal", {
      method: "POST",
      body: JSON.stringify({ action: "deleteMessage", id: clean, ...(adminEmail ? { adminEmail } : {}) }),
    });
    if (reply.ok) return { ok: true };
    return {
      ok: false,
      error: reply.error ?? "Could not delete that message.",
      needsAttention: /not configured|permission/i.test(reply.error ?? ""),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Could not delete that message." };
  }
}

/** Per-mentor permission to release a client's device (clears binding on lock). */
export async function setUserReactivation(email: string, enabled: boolean): Promise<AdminWriteResult> {
  const clean = normalizeEmail(email);
  if (!clean) return { ok: false, error: "Missing email" };
  try {
    const reply = await adminApi<{ ok: boolean; error?: string }>("/api/account", {
      method: "POST",
      body: JSON.stringify({ action: "reactivation-flag", email: clean, value: enabled }),
    });
    return reply.ok ? { ok: true } : { ok: false, error: reply.error ?? "Action failed" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Action failed" };
  }
}

/**
 * PAID MENTORS – REACTIVATION — the bottom list on the admin Reactivation page.
 * Reads `/api/admin-users`, the SAME KV registration records the approval
 * dashboard reads, keeps only rows marked Paid, and normalizes every email so
 * one client appears once.
 */
export async function loadPaidReactivationMentors(): Promise<{
  ok: boolean;
  mentors: PaidReactivationMentor[];
  error?: string;
}> {
  try {
    const reply = await adminApi<{ ok: boolean; users?: ApiUser[]; error?: string }>("/api/admin-users");
    if (!reply.ok) return { ok: false, mentors: [], error: reply.error ?? "Could not load paid mentors" };
    const byEmail = new Map<string, PaidReactivationMentor>();
    for (const row of reply.users ?? []) {
      const email = normalizeEmail(String(row.email ?? ""));
      if (!email || row.isPaid !== true) continue;
      byEmail.set(email, {
        email,
        selfReactivationAllowed: row.selfReactivationAllowed === true,
        selfReactivationSlots: Math.max(0, Math.floor(Number(row.selfReactivationSlots) || 0)),
      });
    }
    return {
      ok: true,
      mentors: Array.from(byEmail.values()).sort((a, b) => a.email.localeCompare(b.email)),
    };
  } catch (error) {
    return {
      ok: false,
      mentors: [],
      error: error instanceof Error ? error.message : "Could not load paid mentors",
    };
  }
}

/** Admin: turn the Allow reactivation switch for one paid mentor on or off. */
export async function setSelfReactivationAllowed(
  email: string,
  enabled: boolean,
): Promise<AdminWriteResult> {
  const clean = normalizeEmail(email);
  if (!clean) return { ok: false, error: "Missing email" };
  try {
    const reply = await adminApi<{ ok: boolean; error?: string }>("/api/account", {
      method: "POST",
      body: JSON.stringify({ action: "self-reactivation-flag", email: clean, value: enabled }),
    });
    return reply.ok ? { ok: true } : { ok: false, error: reply.error ?? "Could not update reactivation" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Could not update reactivation" };
  }
}

/** Admin: set how many reactivations one paid mentor has (atomic in the store). */
export async function setSelfReactivationSlots(
  email: string,
  count: number,
): Promise<AdminWriteResult & { selfReactivationSlots?: number }> {
  const clean = normalizeEmail(email);
  if (!clean) return { ok: false, error: "Missing email" };
  try {
    const reply = await adminApi<{ ok: boolean; error?: string; selfReactivationSlots?: number }>("/api/account", {
      method: "POST",
      body: JSON.stringify({ action: "self-reactivation-slots", email: clean, count }),
    });
    if (!reply.ok) return { ok: false, error: reply.error ?? "Could not save reactivations" };
    return {
      ok: true,
      ...(typeof reply.selfReactivationSlots === "number" ? { selfReactivationSlots: reply.selfReactivationSlots } : {}),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Could not save reactivations" };
  }
}

/** Admin only: remove one bound device by hand. Never touches payment/licence. */
export async function removeUserDevice(
  email: string,
  deviceId: string,
): Promise<AdminWriteResult & { deviceIds?: string[]; deviceSlots?: number }> {
  const clean = normalizeEmail(email);
  const target = deviceId.trim();
  if (!clean || !target) return { ok: false, error: "Missing email or device" };
  try {
    const reply = await adminApi<{
      ok: boolean;
      error?: string;
      deviceIds?: string[];
      deviceSlots?: number;
    }>("/api/account", {
      method: "POST",
      body: JSON.stringify({ action: "remove-device", email: clean, deviceId: target }),
    });
    if (!reply.ok) return { ok: false, error: reply.error ?? "Could not remove that device" };
    return {
      ok: true,
      ...(reply.deviceIds ? { deviceIds: reply.deviceIds } : {}),
      ...(typeof reply.deviceSlots === "number" ? { deviceSlots: reply.deviceSlots } : {}),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Could not remove that device" };
  }
}

/** Persist a broadcast in the KV history with the real recipient count. */
export async function recordBroadcast(
  body: string,
  recipients: number,
  sender: string,
): Promise<AdminWriteResult & { id?: string }> {
  const clean = body.trim();
  if (!clean) return { ok: false, error: "Message is empty" };
  try {
    const reply = await adminApi<{ ok: boolean; id?: string; error?: string }>("/api/portal", {
      method: "POST",
      body: JSON.stringify({
        action: "recordMessage",
        body: clean,
        recipients,
        sender: sender.trim() || "admin",
        sentAt: new Date().toISOString(),
      }),
    });
    return reply.ok && reply.id ? { ok: true, id: reply.id } : { ok: false, error: reply.error ?? "Could not save that message." };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Could not save that message." };
  }
}

/**
 * Approval state for one email from KV (/api/mentor-status).
 * Fails OPEN ("approved", ok:false) so a store hiccup never locks out a paying
 * customer; the payment flag still decides in that case.
 */
export async function getApprovalForEmail(
  email: string,
): Promise<{ status: ApprovalStatus; ok: boolean }> {
  const clean = normalizeEmail(email);
  if (!clean) return { status: "approved", ok: false };
  try {
    const reply = await fetch("/api/mentor-status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: clean }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!reply.ok) return { status: "approved", ok: false };
    const payload = (await reply.json().catch(() => null)) as {
      ok?: boolean;
      found?: boolean;
      status?: string;
    } | null;
    if (!payload || payload.ok !== true || payload.found !== true) return { status: "approved", ok: false };
    const status = text(payload.status).toLowerCase();
    if (status === "approved" || status === "rejected" || status === "pending") {
      return { status, ok: true };
    }
    return { status: "approved", ok: false };
  } catch {
    return { status: "approved", ok: false };
  }
}

/**
 * The cap the ADMIN set for one email, or null when they never set one.
 * Reads the KV registration record via /api/mentor-status; `licenseLimitSet`
 * distinguishes a deliberate 0 from the default 0 of a fresh record.
 */
async function kvLicenseLimit(email: string): Promise<number | null> {
  try {
    const reply = await fetch("/api/mentor-status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!reply.ok) return null;
    const payload = (await reply.json().catch(() => null)) as {
      ok?: boolean;
      found?: boolean;
      licenseLimit?: number;
      licenseLimitSet?: boolean;
    } | null;
    if (!payload || payload.ok !== true || !payload.found) return null;
    if (payload.licenseLimitSet !== true) return null;
    const limit = Number(payload.licenseLimit);
    return Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : null;
  } catch {
    return null;
  }
}

export async function getLicenseCapForEmail(email: string): Promise<number | null> {
  const clean = normalizeEmail(email);
  if (!clean) return null;
  return kvLicenseLimit(clean);
}

/** Count the keys bound to this email in the KV licence store. */
export async function countKeysForEmail(email: string): Promise<number> {
  const clean = normalizeEmail(email);
  if (!clean) return 0;
  const kv = await countLicensesInKv(clean);
  return kv.enabled && kv.ok ? kv.count : 0;
}

/** How long key creation may wait on a cloud lookup. */
export const LICENSE_LOOKUP_DEADLINE_MS = 4_000;

export function withinDeadline<T>(
  task: Promise<T>,
  fallback: T,
  deadlineMs: number = LICENSE_LOOKUP_DEADLINE_MS,
): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), deadlineMs);
    const settle = (value: T) => {
      clearTimeout(timer);
      resolve(value);
    };
    task.then(settle, () => settle(fallback));
  });
}

export type LicenseAllowance = {
  cap: number | null;
  used: number;
};

export async function licenseAllowanceForEmail(opts: {
  email: string;
  fallbackCap?: number | null;
  localUsed?: number;
  deadlineMs?: number;
}): Promise<LicenseAllowance> {
  const rawLocal = opts.localUsed ?? 0;
  const localUsed = Number.isFinite(rawLocal) ? Math.max(0, Math.floor(rawLocal)) : 0;
  const fallbackCap = typeof opts.fallbackCap === "number" ? opts.fallbackCap : null;
  const clean = opts.email.trim().toLowerCase();
  if (!clean) return { cap: fallbackCap, used: localUsed };
  const deadline = opts.deadlineMs ?? LICENSE_LOOKUP_DEADLINE_MS;
  const [capValue, liveUsed] = await Promise.all([
    withinDeadline(getLicenseCapForEmail(clean), null, deadline),
    withinDeadline(countKeysForEmail(clean), localUsed, deadline),
  ]);
  return {
    cap: capValue ?? fallbackCap,
    used: Math.max(localUsed, liveUsed),
  };
}

/** The KV licence cap for one email, or `fallback` when the admin never set one. */
export async function getLicenseLimitForEmail(email: string, fallback: number): Promise<number> {
  const clean = normalizeEmail(email);
  if (!clean) return fallback;
  const limit = await kvLicenseLimit(clean);
  return limit ?? fallback;
}
