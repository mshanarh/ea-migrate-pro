/**
 * Shared server-side registration store for /api/register, /api/admin-users
 * and /api/admin-approve. Records live in Vercel KV / Upstash Redis (REST),
 * keyed by email in one hash: `eamp:registrations` → field = email, value = JSON.
 * Underscore prefix keeps Vercel from exposing this file as a route.
 */
import { pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";

export type ApprovalState = "pending" | "approved" | "rejected";

export type Registration = {
  email: string;
  firstName: string;
  displayName: string;
  username: string;
  whatsapp: string;
  passwordHash: string;
  passwordSalt: string;
  createdAt: string;
  updatedAt: string;
  status: ApprovalState;
  isPaid: boolean;
  paidAt: string | null;
  licenseLimit: number;
  /**
   * TRUE ONLY WHEN THE ADMIN PRESSED "Save limit".
   *
   * `licenseLimit: 0` is the default of every record this store creates (an
   * approval, a payment change, a future device bind), so it cannot be read as
   * "the admin allowed zero keys" — that would lock every freshly approved
   * mentor out of key creation, which is the dead end the dashboard explicitly
   * falls back to 2000 keys to avoid. The limit counts only when this flag says
   * the number was chosen on purpose ("Save limit" with 0 IS a deliberate
   * block, and it is honoured).
   */
  licenseLimitSet?: boolean;
  /**
   * Devices allowed to sign in to this email. Replaces the single `deviceId`.
   * Old records are migrated lazily: their `deviceId` is moved into this list
   * the first time the record is read or written, so nobody is signed out.
   */
  deviceIds?: string[];
  /** How many devices may be bound at once. Paid accounts start at 1; each reactivation adds 1. */
  deviceSlots?: number;
  /** @deprecated legacy single-device field — read only; migrated into `deviceIds`. */
  deviceId?: string | null;
  /**
   * May this account release a client's device? Locked unless an admin turned
   * it on (the 🔒 next to Approve). Admins and owners are always unlocked.
   */
  reactivationEnabled?: boolean;
  /**
   * SELF-SERVICE REACTIVATION — the admin's "Paid Mentors – Reactivation"
   * switch. When ON, a paid mentor may add a device slot to their OWN account
   * from their side, one per granted slot. Separate from `reactivationEnabled`
   * (the mentor's permission to release a client) so the approval page and its
   * flag are untouched.
   */
  selfReactivationAllowed?: boolean;
  /** Remaining self-reactivation slots the admin granted to this account. */
  selfReactivationSlots?: number;
  /**
   * CONSOLE ADMIN — written only by "Make Admin". The fixed OWNER_ADMIN_EMAILS
   * list and ADMIN_EMAILS still identify platform admins without a record, so
   * the owner can always get in; this flag lets an admin promote somebody the
   * list has never heard of. It is a ROLE, never a payment receipt.
   */
  isAdmin?: boolean;
  /** Three-digit mentor ID assigned once and then kept. */
  mentorId?: string;
};

/** What the admin console receives — never the password hash/salt. */
export type PublicRegistration = Omit<Registration, "passwordHash" | "passwordSalt">;

export type ApiRequest = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
};
export type ApiResponse = {
  status(code: number): ApiResponse;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
};

const HASH_KEY = "eamp:registrations";

const OWNER_ADMIN_EMAILS = [
  "biyasentobeko222@gmail.com",
  "biyasentobeko222@gmail",
  "admin@eamigrate.pro",
  "ntobekotraders.official@gmail.com",
];

/**
 * THE ONE ADDRESS THAT SHORT-CIRCUITS THE SUBSCRIPTION GATE.
 *
 * `isAdminEmail` below is a ROLE check — it decides who may use the console,
 * and it grows with ADMIN_EMAILS. The access gate needs something narrower:
 * skipping the stores is a payment exemption, not a role, so an admin whose
 * account holds no paid record must still be answered from the stores exactly
 * like any other customer (reported as `paid`, never as `admin`). Only the
 * owner's own address skips them, and it does so before any store is read, so
 * nothing a store says — or fails to say — can send that address to plans.
 */
const SOLE_ADMIN_EMAILS = ["biyasentobeko222@gmail.com", "biyasentobeko222@gmail"];

export function isSoleAdminEmail(email: string): boolean {
  return SOLE_ADMIN_EMAILS.includes(email);
}

function kvConfig() {
  const url = (process.env["KV_REST_API_URL"] ?? process.env["UPSTASH_REDIS_REST_URL"] ?? "").trim().replace(/\/+$/, "");
  const token = (process.env["KV_REST_API_TOKEN"] ?? process.env["UPSTASH_REDIS_REST_TOKEN"] ?? "").trim();
  return url && token ? { url, token } : null;
}

export function storeConfigured(): boolean {
  return kvConfig() !== null;
}

async function kv(command: (string | number)[]): Promise<unknown> {
  const config = kvConfig();
  if (!config) throw new Error("Registration storage is not configured (KV_REST_API_URL / KV_REST_API_TOKEN)");
  const response = await fetch(config.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(10_000),
  });
  const payload = (await response.json().catch(() => ({}))) as { result?: unknown; error?: string };
  if (!response.ok || payload.error) throw new Error(payload.error ?? `Storage error ${response.status}`);
  return payload.result;
}

export function normalizeEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function isAdminEmail(email: string): boolean {
  const extra = (process.env["ADMIN_EMAILS"] ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return OWNER_ADMIN_EMAILS.includes(email) || extra.includes(email);
}

export function adminFromRequest(request: ApiRequest): string | null {
  const raw = request.headers?.["x-admin-email"];
  const email = normalizeEmail(Array.isArray(raw) ? raw[0] : raw);
  return email && isAdminEmail(email) ? email : null;
}

/** The signed-in email the browser sent with an account request (any role). */
export function requesterEmailFromRequest(request: ApiRequest): string {
  const raw = request.headers?.["x-admin-email"];
  return normalizeEmail(Array.isArray(raw) ? raw[0] : raw);
}

export function parseBody(request: ApiRequest): Record<string, unknown> {
  if (typeof request.body === "string") {
    try {
      return JSON.parse(request.body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return request.body && typeof request.body === "object" ? (request.body as Record<string, unknown>) : {};
}

export function hashPassword(password: string): { hash: string; salt: string } {
  const salt = randomBytes(16).toString("hex");
  const hash = pbkdf2Sync(password, salt, 100_000, 32, "sha256").toString("hex");
  return { hash, salt };
}

/**
 * Check a password against the stored PBKDF2 hash with a timing-safe compare.
 * Returns "legacy" when the record has no password hash or salt (accounts
 * created before registration moved to KV), so the caller can ask the user to
 * reset instead of treating them as wrong credentials.
 */
export function verifyPassword(
  password: string,
  hash: unknown,
  salt: unknown,
): "ok" | "wrong" | "legacy" {
  if (typeof hash !== "string" || typeof salt !== "string" || !hash || !salt) return "legacy";
  const expected = Buffer.from(hash, "hex");
  if (expected.length === 0) return "legacy";
  let actual: Buffer;
  try {
    actual = pbkdf2Sync(password, salt, 100_000, 32, "sha256");
  } catch {
    return "wrong";
  }
  if (expected.length !== actual.length) return "wrong";
  return timingSafeEqual(expected, actual) ? "ok" : "wrong";
}

export const DEFAULT_DEVICE_SLOTS = 1;

export type DeviceAccess = { deviceIds: string[]; deviceSlots: number };

/**
 * Read the allowed-device list and slot count from a record, migrating the
 * legacy single `deviceId` into the list in memory. Never drops a device.
 */
export function readDeviceAccess(record: Registration | null): DeviceAccess {
  if (!record) return { deviceIds: [], deviceSlots: DEFAULT_DEVICE_SLOTS };
  const raw = Array.isArray(record.deviceIds) ? record.deviceIds : [];
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (value && !ids.includes(value)) ids.push(value);
  }
  const legacy = typeof record.deviceId === "string" ? record.deviceId.trim() : "";
  if (legacy && !ids.includes(legacy)) ids.push(legacy);
  const rawSlots = Number(record.deviceSlots);
  const slots = Number.isFinite(rawSlots) && rawSlots >= 1 ? Math.floor(rawSlots) : DEFAULT_DEVICE_SLOTS;
  return { deviceIds: ids, deviceSlots: Math.max(slots, ids.length, DEFAULT_DEVICE_SLOTS) };
}

/** Canonical stored form: device list + slots, no legacy single deviceId. */
function withCanonicalDevices(record: Registration): Registration {
  const access = readDeviceAccess(record);
  const { deviceId: _legacy, ...rest } = record;
  return { ...rest, deviceIds: access.deviceIds, deviceSlots: access.deviceSlots };
}

export async function getRegistration(email: string): Promise<Registration | null> {
  const raw = await kv(["HGET", HASH_KEY, email]);
  if (typeof raw !== "string") return null;
  try {
    return withCanonicalDevices(JSON.parse(raw) as Registration);
  } catch {
    return null;
  }
}

/** Writes only when the email is new. Returns false when it already exists. */
export async function createRegistration(record: Registration): Promise<boolean> {
  const result = await kv(["HSETNX", HASH_KEY, record.email, JSON.stringify(withCanonicalDevices(record))]);
  return Number(result) === 1;
}

export async function saveRegistration(record: Registration): Promise<void> {
  await kv([
    "HSET",
    HASH_KEY,
    record.email,
    JSON.stringify({ ...withCanonicalDevices(record), updatedAt: new Date().toISOString() }),
  ]);
}

export async function listRegistrations(): Promise<PublicRegistration[]> {
  const raw = await kv(["HVALS", HASH_KEY]);
  const rows: PublicRegistration[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item !== "string") continue;
    try {
      rows.push(toPublic(withCanonicalDevices(JSON.parse(item) as Registration)));
    } catch {
      /* skip corrupted record */
    }
  }
  return rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export function toPublic(record: Registration): PublicRegistration {
  const { passwordHash: _hash, passwordSalt: _salt, ...rest } = record;
  return rest;
}

/** All device ids allowed for this email (legacy single id migrated in). */
export async function getDeviceIdsForEmail(email: string): Promise<string[]> {
  const registration = await getRegistration(email);
  return readDeviceAccess(registration).deviceIds;
}

export async function getDeviceAccessForEmail(email: string): Promise<DeviceAccess> {
  const registration = await getRegistration(email);
  return readDeviceAccess(registration);
}

/** Get the first allowed device id (legacy compatibility), or null when none. */
export async function getDeviceIdForEmail(email: string): Promise<string | null> {
  const registration = await getRegistration(email);
  return readDeviceAccess(registration).deviceIds[0] ?? null;
}

/**
 * Bind this email to a device Id in Upstash. Adds the device only when a slot
 * is free; never removes another device. Returns the outcome so callers can
 * answer "full" without a second read.
 */
export async function bindDeviceForEmail(
  email: string,
  deviceId: string,
): Promise<{ ok: boolean; alreadyBound: boolean; full: boolean; access: DeviceAccess }> {
  const registration = await getRegistration(email);
  if (!registration) {
    const access: DeviceAccess = { deviceIds: [deviceId], deviceSlots: DEFAULT_DEVICE_SLOTS };
    const now = new Date().toISOString();
    await saveRegistration({
      email,
      firstName: "",
      displayName: "",
      username: "",
      whatsapp: "",
      passwordHash: "",
      passwordSalt: "",
      createdAt: now,
      updatedAt: now,
      status: "pending",
      isPaid: false,
      paidAt: null,
      licenseLimit: 0,
      ...access,
    });
    return { ok: true, alreadyBound: false, full: false, access };
  }
  const access = readDeviceAccess(registration);
  if (access.deviceIds.includes(deviceId)) {
    return { ok: true, alreadyBound: true, full: false, access };
  }
  if (access.deviceIds.length >= access.deviceSlots) {
    return { ok: false, alreadyBound: false, full: true, access };
  }
  const next: DeviceAccess = {
    deviceIds: [...access.deviceIds, deviceId],
    deviceSlots: access.deviceSlots,
  };
  await saveRegistration({ ...registration, ...next });
  return { ok: true, alreadyBound: false, full: false, access: next };
}

/** Legacy helper — keeps the single-device call shape, now stored in the list. */
export async function setDeviceIdForEmail(email: string, deviceId: string): Promise<void> {
  const registration = await getRegistration(email);
  if (registration) {
    const access = readDeviceAccess(registration);
    const ids = access.deviceIds.includes(deviceId) ? access.deviceIds : [...access.deviceIds, deviceId];
    await saveRegistration({ ...registration, deviceIds: ids, deviceSlots: Math.max(access.deviceSlots, ids.length) });
  } else {
    await bindDeviceForEmail(email, deviceId);
  }
}

/**
 * WRITE ONE FIELD OF AN EXISTING RECORD, leaving everything else intact.
 *
 * Every mutation below goes through here so a payment write can never rewrite
 * a mentor's licence limit, a device bind can never clear a payment flag, and
 * a reactivation can never touch an expiry. Returns false when there is no
 * record to patch — a write that matched nothing is not a success.
 */
async function patchRegistration(
  email: string,
  patch: Partial<Registration>,
): Promise<{ ok: boolean; record: Registration | null }> {
  const existing = await getRegistration(email);
  if (!existing) return { ok: false, record: null };
  const next: Registration = { ...existing, ...patch, email: existing.email, updatedAt: new Date().toISOString() };
  await saveRegistration(next);
  return { ok: true, record: next };
}

/**
 * MARK AN ACCOUNT PAID / UNPAID — the admin console's "Mark paid".
 *
 * `paidAt` is the receipt and `isPaid` follows it, EXCEPT for an explicit
 * revocation, which writes `isPaid: false, paidAt: null` (the marker the access
 * check reads as "revoked" rather than "never paid").
 */
export async function setPaidStatus(
  email: string,
  paid: boolean,
): Promise<{ ok: boolean; error?: string; record?: Registration }> {
  const address = normalizeEmail(email);
  if (!address) return { ok: false, error: "email is required" };
  const existing = await getRegistration(address);
  if (!existing) {
    return { ok: false, error: "That email is not registered — it must sign up before it can be marked paid." };
  }
  const paidAt = paid ? new Date().toISOString() : null;
  const patched = await patchRegistration(address, { isPaid: paid, paidAt });
  return patched.ok && patched.record ? { ok: true, record: patched.record } : { ok: false, error: "The record could not be written" };
}

/**
 * HOW MANY ADMINS EXIST — the owner-bootstrap question, answered from KV.
 * The fixed allowlist counts as admins even with no record, because those
 * emails already have console access.
 */
export async function countAdmins(): Promise<number> {
  const rows = await listRegistrations();
  return rows.filter((row) => row.isAdmin === true || isAdminEmail(row.email)).length;
}

/** ADMIN ROLE — a role is not a receipt: this never changes payment. */
export async function setAdminFlag(email: string, admin: boolean): Promise<{ ok: boolean; error?: string }> {
  const address = normalizeEmail(email);
  if (!address) return { ok: false, error: "email is required" };
  const patched = await patchRegistration(address, { isAdmin: admin });
  return patched.ok ? { ok: true } : { ok: false, error: "That email is not registered" };
}

/** The 🔒 toggle: may this account release a client's device? */
export async function setReactivationFlag(
  email: string,
  enabled: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const address = normalizeEmail(email);
  if (!address) return { ok: false, error: "email is required" };
  const patched = await patchRegistration(address, { reactivationEnabled: enabled });
  return patched.ok ? { ok: true } : { ok: false, error: "That email is not registered" };
}

/* ── self-service reactivation (Paid Mentors – Reactivation) ─────────── */

/** Parse the JSON string a Lua script returns. */
function parseLuaJson(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * ADD REACTIVATION SLOTS — atomic increment of one record's remaining slots.
 * Runs in Redis Lua so two admins saving at once cannot lose a count.
 */
const SELF_SLOTS_ADD_LUA = `
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then
  return cjson.encode({ ok = false, error = 'That email is not registered' })
end
local ok, rec = pcall(cjson.decode, raw)
if not ok or type(rec) ~= 'table' then
  return cjson.encode({ ok = false, error = 'The account record could not be read' })
end
local add = tonumber(ARGV[2]) or 0
if add < 1 then
  return cjson.encode({ ok = false, error = 'Enter at least 1 slot' })
end
local current = tonumber(rec.selfReactivationSlots or 0) or 0
if current < 0 then current = 0 end
local nextSlots = current + math.floor(add)
rec.selfReactivationSlots = nextSlots
rec.updatedAt = ARGV[3]
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(rec))
return cjson.encode({ ok = true, selfReactivationSlots = nextSlots })
`;

/**
 * USE ONE REACTIVATION SLOT — one Redis Lua script that checks the switch and
 * the remaining slots, uses 1 slot and adds 1 device slot together. A double
 * tap cannot use two slots: the second run sees the decremented count (or the
 * lock) and is refused. Existing bound devices are kept — nothing is removed.
 */
const SELF_SLOTS_CONSUME_LUA = `
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then
  return cjson.encode({ ok = false, error = 'That email is not registered.' })
end
local ok, rec = pcall(cjson.decode, raw)
if not ok or type(rec) ~= 'table' then
  return cjson.encode({ ok = false, error = 'The account record could not be read.' })
end
if rec.isPaid ~= true then
  return cjson.encode({ ok = false, notPaid = true, error = 'Reactivation is only for paid accounts.' })
end
if rec.selfReactivationAllowed ~= true then
  return cjson.encode({ ok = false, locked = true, error = 'Contact admin for reactivation.' })
end
local left = tonumber(rec.selfReactivationSlots or 0) or 0
if left < 1 then
  return cjson.encode({ ok = false, locked = true, noSlots = true, error = 'Contact admin for reactivation.' })
end
local ids = {}
local seen = {}
if type(rec.deviceIds) == 'table' then
  for _, id in ipairs(rec.deviceIds) do
    if type(id) == 'string' and id ~= '' and not seen[id] then
      seen[id] = true
      table.insert(ids, id)
    end
  end
end
if type(rec.deviceId) == 'string' and rec.deviceId ~= '' and not seen[rec.deviceId] then
  seen[rec.deviceId] = true
  table.insert(ids, rec.deviceId)
end
local deviceSlots = tonumber(rec.deviceSlots or 1) or 1
if deviceSlots < 1 then deviceSlots = 1 end
if deviceSlots < #ids then deviceSlots = #ids end
deviceSlots = deviceSlots + 1
local remaining = left - 1
rec.deviceIds = ids
rec.deviceSlots = deviceSlots
rec.deviceId = nil
rec.selfReactivationSlots = remaining
rec.updatedAt = ARGV[2]
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(rec))
return cjson.encode({ ok = true, deviceIds = ids, deviceSlots = deviceSlots, selfReactivationSlots = remaining })
`;

export async function setSelfReactivationAllowed(
  email: string,
  enabled: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const address = normalizeEmail(email);
  if (!address) return { ok: false, error: "email is required" };
  const patched = await patchRegistration(address, { selfReactivationAllowed: enabled });
  return patched.ok ? { ok: true } : { ok: false, error: "That email is not registered" };
}

export async function addSelfReactivationSlots(
  email: string,
  slots: number,
): Promise<{ ok: boolean; error?: string; selfReactivationSlots?: number }> {
  const address = normalizeEmail(email);
  const add = Math.floor(Number(slots));
  if (!address) return { ok: false, error: "email is required" };
  if (!Number.isFinite(add) || add < 1) return { ok: false, error: "Enter at least 1 slot" };
  const result = parseLuaJson(
    await kv(["EVAL", SELF_SLOTS_ADD_LUA, "1", HASH_KEY, address, String(add), new Date().toISOString()]),
  );
  if (result["ok"] !== true) {
    return {
      ok: false,
      error: typeof result["error"] === "string" ? result["error"] : "The slots could not be added",
    };
  }
  const left = Number(result["selfReactivationSlots"]);
  return { ok: true, ...(Number.isFinite(left) ? { selfReactivationSlots: left } : {}) };
}

export async function consumeSelfReactivationSlot(
  email: string,
): Promise<{
  ok: boolean;
  error?: string;
  locked?: boolean;
  noSlots?: boolean;
  notPaid?: boolean;
  deviceIds?: string[];
  deviceSlots?: number;
  selfReactivationSlots?: number;
}> {
  const address = normalizeEmail(email);
  if (!address) return { ok: false, error: "email is required" };
  const result = parseLuaJson(
    await kv(["EVAL", SELF_SLOTS_CONSUME_LUA, "1", HASH_KEY, address, new Date().toISOString()]),
  );
  if (result["ok"] !== true) {
    return {
      ok: false,
      error: typeof result["error"] === "string" ? result["error"] : "The device slot could not be added",
      ...(result["locked"] === true ? { locked: true } : {}),
      ...(result["noSlots"] === true ? { noSlots: true } : {}),
      ...(result["notPaid"] === true ? { notPaid: true } : {}),
    };
  }
  const ids = Array.isArray(result["deviceIds"])
    ? result["deviceIds"].filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const deviceSlots = Number(result["deviceSlots"]);
  const left = Number(result["selfReactivationSlots"]);
  return {
    ok: true,
    deviceIds: ids,
    ...(Number.isFinite(deviceSlots) ? { deviceSlots } : {}),
    ...(Number.isFinite(left) ? { selfReactivationSlots: left } : {}),
  };
}

/**
 * CLEAR ONLY THE DEVICE BINDING.
 *
 * Payment, `paidAt`, licence limit, approval status, EA config and the licence
 * keys themselves are all left exactly as they were — releasing a device is a
 * device action, not a subscription action. Returns the record so the caller
 * can prove the payment flag survived.
 */
/**
 * ADD ONE DEVICE SLOT — what a reactivation does. It never removes a device:
 * the old phone stays signed in while the new device can bind too.
 */
export async function addDeviceSlotForEmail(
  email: string,
): Promise<{ ok: boolean; error?: string; deviceIds?: string[]; deviceSlots?: number; record?: Registration }> {
  const address = normalizeEmail(email);
  if (!address) return { ok: false, error: "email is required" };
  const record = await getRegistration(address);
  if (!record) return { ok: false, error: "That email is not registered" };
  const access = readDeviceAccess(record);
  const next = { deviceIds: access.deviceIds, deviceSlots: access.deviceSlots + 1 };
  const patched = await patchRegistration(address, next);
  if (!patched.ok || !patched.record) return { ok: false, error: "The device slots could not be written" };
  const saved = readDeviceAccess(patched.record);
  return { ok: true, deviceIds: saved.deviceIds, deviceSlots: saved.deviceSlots, record: patched.record };
}

/**
 * REMOVE ONE DEVICE by hand (admin console). Only `deviceIds` changes —
 * payment, licence, subscription and slot count stay untouched.
 */
export async function removeDeviceForEmail(
  email: string,
  deviceId: string,
): Promise<{ ok: boolean; error?: string; deviceIds?: string[]; deviceSlots?: number; removed?: boolean }> {
  const address = normalizeEmail(email);
  const target = deviceId.trim();
  if (!address) return { ok: false, error: "email is required" };
  if (!target) return { ok: false, error: "deviceId is required" };
  const record = await getRegistration(address);
  if (!record) return { ok: false, error: "That email is not registered" };
  const access = readDeviceAccess(record);
  const removed = access.deviceIds.includes(target);
  const next: DeviceAccess = {
    deviceIds: access.deviceIds.filter((id) => id !== target),
    deviceSlots: access.deviceSlots,
  };
  const patched = await patchRegistration(address, next);
  if (!patched.ok) return { ok: false, error: "The device could not be removed" };
  return { ok: true, removed, deviceIds: next.deviceIds, deviceSlots: next.deviceSlots };
}

/** Legacy helper retained for callers/tests that clear a binding explicitly. */
export async function clearDeviceBinding(
  email: string,
): Promise<{ ok: boolean; error?: string; clearedAt?: string; record?: Registration }> {
  const address = normalizeEmail(email);
  if (!address) return { ok: false, error: "email is required" };
  const patched = await patchRegistration(address, { deviceIds: [], deviceId: null });
  if (!patched.ok) return { ok: false, error: "That email is not registered" };
  return {
    ok: true,
    clearedAt: new Date().toISOString(),
    ...(patched.record ? { record: patched.record } : {}),
  };
}

/**
 * THE RAW REDIS COMMAND RUNNER, for the OTHER KV-backed stores in /api.
 *
 * Every record that used to live in a Supabase table now lives here instead:
 * registrations + approval + payment + licence limit already do (see the file
 * header), and the ISSUED LICENCE KEYS joined them so key generation and key
 * activation stop depending on a database that answers "exceed_egress_quota".
 * `api/_handlers/licenses.ts` uses this.
 *
 * Exported rather than duplicated on purpose: the URL/token pair, the 10s
 * timeout and the error shape are the parts that must never drift between
 * stores — a second copy is how one store silently keeps talking to an old
 * endpoint after the credentials are rotated.
 */
export function kvCommand(command: (string | number)[]): Promise<unknown> {
  return kv(command);
}

/** A READ through the same client — for diagnostics that must not write. */
export function kvRead(command: (string | number)[]): Promise<unknown> {
  return kv(command);
}

/**
 * WHICH VARIABLE NAMES THIS DEPLOYMENT ACTUALLY HAS.
 *
 * Names only — never the values, never the token. A diagnostic page uses this
 * to say "KV_REST_API_URL is missing on the server" instead of guessing, which
 * is the difference between a five-second answer and another round of hearsay.
 */
export function storeConfigInfo(): { urlVar: string | null; tokenVar: string | null } {
  const url = (process.env["KV_REST_API_URL"] ?? process.env["UPSTASH_REDIS_REST_URL"] ?? "").trim();
  const token = (process.env["KV_REST_API_TOKEN"] ?? process.env["UPSTASH_REDIS_REST_TOKEN"] ?? "").trim();
  return {
    urlVar: url ? "KV_REST_API_URL" : null,
    tokenVar: token ? "KV_REST_API_TOKEN" : null,
  };
}

/**
 * CLEAR ONE DEVICE BINDING AND RETURN THE PREVIOUS VALUE.
 *
 * The previous id is returned (not just true/false) so the caller can log what
 * it released and prove a re-run was a no-op. Nothing else in the record is
 * touched — see `clearDeviceBinding`, which does the same write for /api/account.
 */
export async function clearDeviceIdForEmail(email: string): Promise<string | null> {
  const address = normalizeEmail(email);
  if (!address) return null;
  const record = await getRegistration(address);
  if (!record) return null;
  const previous = readDeviceAccess(record).deviceIds[0] ?? null;
  if (previous) await saveRegistration({ ...record, deviceIds: [], deviceId: null });
  return previous;
}
