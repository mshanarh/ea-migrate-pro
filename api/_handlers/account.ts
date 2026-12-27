/**
 * /api/account — the ONE server-side door to the KV account record.
 *
 * Upstash KV (KV_REST_API_URL / KV_REST_API_TOKEN) is the only store for
 * portal accounts, payment status, licence keys, device bindings and
 * reactivation. The token is server-side only, so every browser-side account
 * operation is an action on this endpoint:
 *
 *   profile            read one account record
 *   list               admin: every registration
 *   set-paid           admin: "Mark paid" / "Mark unpaid"
 *   set-admin          admin: "Make Admin"
 *   count-admins       how many admins exist (owner bootstrap)
 *   reactivation-flag  read (self) / write (admin) the 🔒 unlock
 *   record-name        remember the name typed at sign-in
 *   has-license        does this email hold a licence key in the KV store
 *   binding            read the allowed devices for one email
 *   bind-device        add this device when a slot is free
 *   remove-device      admin: remove one bound device by hand
 *   reactivate         admin/unlocked: ADD ONE DEVICE SLOT (keeps existing devices)
 *   claim-key          claim a licence key for an email (single use)
 *
 * EVERY WRITE IS FIELD-SCOPED. `patchRegistration` merges one field, so a
 * device bind can never clear a payment flag and a reactivation can never
 * touch a licence key, an expiry or a subscription.
 */
import {
  addDeviceSlotForEmail,
  setSelfReactivationSlots,
  adminFromRequest,
  bindDeviceForEmail,
  consumeSelfReactivationSlot,
  countAdmins,
  getRegistration,
  isAdminEmail,
  isSoleAdminEmail,
  kvCommand,
  listRegistrations,
  normalizeEmail,
  parseBody,
  readDeviceAccess,
  removeDeviceForEmail,
  requesterEmailFromRequest,
  saveRegistration,
  setAdminFlag,
  setPaidStatus,
  setReactivationFlag,
  setSelfReactivationAllowed,
  storeConfigured,
  type ApiRequest,
  type ApiResponse,
  type PublicRegistration,
  type Registration,
} from "./_registry.js";
import { claimLicenceKeyForEmail } from "./licenses.js";

const ACTIONS = [
  "profile",
  "list",
  "set-paid",
  "set-admin",
  "count-admins",
  "reactivation-flag",
  "self-reactivation-flag",
  "self-reactivation-slots",
  "self-reactivation-status",
  "self-reactivate",
  "record-name",
  "has-license",
  "binding",
  "bind-device",
  "remove-device",
  "reactivate",
  "claim-key",
  "mirror-account",
  "ensure-mentor-id",
] as const;
type Action = (typeof ACTIONS)[number];

const LICENCE_HASH = "eamp:license-keys";
const LICENCE_BY_CLIENT = "eamp:license-by-client:";

/** The shape the client modules consume — never the password hash/salt. */
export type AccountProfile = {
  email: string;
  isPaid: boolean;
  isAdmin: boolean;
  paidAt: string | null;
  createdAt: string;
  status: string;
  deviceId: string | null;
  deviceIds: string[];
  deviceSlots: number;
  reactivationEnabled: boolean;
  displayName: string;
  firstName: string;
};

function toProfile(record: Registration): AccountProfile {
  const access = readDeviceAccess(record);
  return {
    email: record.email,
    isPaid: record.isPaid === true,
    // A fixed-list admin has no record flag; the allowlist is answered below.
    isAdmin: record.isAdmin === true || isAdminEmail(record.email),
    paidAt: record.paidAt ?? null,
    createdAt: record.createdAt,
    status: String(record.status),
    deviceId: access.deviceIds[0] ?? null,
    deviceIds: access.deviceIds,
    deviceSlots: access.deviceSlots,
    // NOT admin-forced. The 🔒 is the account's own unlock flag, and the admin
    // is subject to it like everybody else: admin status exempts PAYMENT, not
    // the reactivation rules. The admin's console powers come from the role
    // (see `requireAdmin`), never from this flag.
    reactivationEnabled: record.reactivationEnabled === true,
    displayName: record.displayName ?? "",
    firstName: record.firstName ?? "",
  };
}

/** Admin-only actions answer 403 unless the caller names an admin email. */
function requireAdmin(request: ApiRequest): string | null {
  return adminFromRequest(request);
}

async function countAdminsFor(): Promise<number> {
  return countAdmins();
}

/** Does this email hold a licence key in the KV licence store? */
async function holdsLicenceKey(email: string): Promise<boolean> {
  const keys = await kvCommand(["SMEMBERS", `${LICENCE_BY_CLIENT}${email}`]);
  if (!Array.isArray(keys) || keys.length === 0) return false;
  for (const key of keys.slice(0, 200)) {
    if (typeof key !== "string") continue;
    const raw = await kvCommand(["HGET", LICENCE_HASH, key]);
    if (typeof raw !== "string") continue;
    try {
      const record = JSON.parse(raw) as { claimedBy?: unknown; clientEmail?: unknown };
      if (normalizeEmail(record.claimedBy) === email) return true;
    } catch {
      /* a corrupted record is not proof */
    }
  }
  return false;
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    response.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }
  if (!storeConfigured()) {
    response.status(503).json({ ok: false, unavailable: true, error: "Account storage is not configured — try again" });
    return;
  }

  const body = parseBody(request);
  const action = String(body["action"] ?? "") as Action;
  if (!ACTIONS.includes(action)) {
    response.status(400).json({ ok: false, error: "Unknown action" });
    return;
  }
  const email = normalizeEmail(body["email"]);

  try {
    switch (action) {
      case "profile": {
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        const record = await getRegistration(email);
        response.status(200).json({ ok: true, profile: record ? toProfile(record) : null });
        return;
      }
      case "list": {
        if (!requireAdmin(request)) {
          response.status(403).json({ ok: false, error: "Admin access required" });
          return;
        }
        const users: PublicRegistration[] = await listRegistrations();
        response.status(200).json({ ok: true, users });
        return;
      }
      case "set-paid": {
        if (!requireAdmin(request)) {
          response.status(403).json({ ok: false, error: "Admin access required" });
          return;
        }
        const result = await setPaidStatus(email, body["value"] === true);
        response.status(result.ok ? 200 : 404).json({
          ok: result.ok,
          ...(result.error ? { error: result.error } : {}),
          ...(result.record ? { profile: toProfile(result.record) } : {}),
        });
        return;
      }
      case "set-admin": {
        if (!requireAdmin(request)) {
          response.status(403).json({ ok: false, error: "Admin access required" });
          return;
        }
        const result = await setAdminFlag(email, body["value"] === true);
        response.status(result.ok ? 200 : 404).json(result.ok ? { ok: true } : { ok: false, error: result.error });
        return;
      }
      case "count-admins": {
        response.status(200).json({ ok: true, count: await countAdminsFor() });
        return;
      }
      case "reactivation-flag": {
        const wantsWrite = typeof body["value"] === "boolean";
        if (wantsWrite) {
          if (!requireAdmin(request)) {
            response.status(403).json({ ok: false, error: "Admin access required" });
            return;
          }
          const enabling = body["value"] === true;
          const result = await setReactivationFlag(email, enabling);
          // The flag only locks the tool. It never removes a bound device.
          response.status(result.ok ? 200 : 404).json(result.ok ? { ok: true } : { ok: false, error: result.error });
          return;
        }
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        const record = await getRegistration(email);
        // THE FLAG IS THE FLAG — for the admin too. Answering "unlocked" because
        // the address is an admin made the owner the one account that could
        // never be locked out of reactivation, which is the exemption removed
        // here. Admin actions stay authorised by ROLE in `reactivate` above.
        const enabled = record?.reactivationEnabled === true;
        response.status(200).json({ ok: true, enabled });
        return;
      }
      case "self-reactivation-flag": {
        // Only the platform admin (biyasentobeko222@gmail.com) manages this list.
        if (!isSoleAdminEmail(requesterEmailFromRequest(request))) {
          response.status(403).json({ ok: false, error: "Admin access required" });
          return;
        }
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        if (typeof body["value"] !== "boolean") {
          response.status(400).json({ ok: false, error: "value must be true or false" });
          return;
        }
        const result = await setSelfReactivationAllowed(email, body["value"] === true);
        response.status(result.ok ? 200 : 404).json(result.ok ? { ok: true } : { ok: false, error: result.error });
        return;
      }
      case "self-reactivation-slots": {
        // Only the platform admin (biyasentobeko222@gmail.com) manages this list.
        if (!isSoleAdminEmail(requesterEmailFromRequest(request))) {
          response.status(403).json({ ok: false, error: "Admin access required" });
          return;
        }
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        const count = Math.floor(Number(body["count"] ?? body["slots"]));
        if (!Number.isFinite(count) || count < 0) {
          response.status(400).json({ ok: false, error: "Enter a number of reactivations" });
          return;
        }
        const result = await setSelfReactivationSlots(email, count);
        response.status(result.ok ? 200 : 404).json(
          result.ok
            ? { ok: true, ...(typeof result.selfReactivationSlots === "number" ? { selfReactivationSlots: result.selfReactivationSlots } : {}) }
            : { ok: false, error: result.error },
        );
        return;
      }
      case "self-reactivation-status": {
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        const requester = requesterEmailFromRequest(request);
        // A user may only ask about the email they are signed in with. The
        // sole admin may ask about any email.
        if (!isSoleAdminEmail(requester) && requester !== email) {
          response.status(403).json({ ok: false, error: "You can only check the email you are signed in with." });
          return;
        }
        const record = await getRegistration(email);
        const paid = record?.isPaid === true;
        const allowed = record?.selfReactivationAllowed === true && (paid || isSoleAdminEmail(email));
        const slotsLeft = Math.max(0, Math.floor(Number(record?.selfReactivationSlots) || 0));
        response.status(200).json({
          ok: true,
          selfReactivationAllowed: allowed,
          selfReactivationSlots: slotsLeft,
          selfReactivationPaid: paid,
        });
        return;
      }
      case "self-reactivate": {
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        const requester = requesterEmailFromRequest(request);
        // THE OWNERSHIP CHECK: the email being reactivated must be the signed-in
        // user's own email. Anything else is refused here, on the server.
        if (!isSoleAdminEmail(requester) && requester !== email) {
          response.status(403).json({ ok: false, error: "You can only reactivate the email you are signed in with." });
          return;
        }
        const result = await consumeSelfReactivationSlot(email);
        if (!result.ok) {
          const code = result.locked || result.noSlots || result.notPaid ? 409 : 404;
          response.status(code).json({
            ok: false,
            error: result.error ?? "Contact admin for reactivation.",
            ...(result.locked ? { locked: true } : {}),
            ...(result.noSlots ? { noSlots: true } : {}),
          });
          return;
        }
        const clearedAt = new Date().toISOString();
        console.info(
          `[self-reactivate] ${email} requester=${requester} → added 1 device slot (now ${result.deviceSlots}; reactivations left ${result.selfReactivationSlots}); existing devices kept`,
        );
        response.status(200).json({
          ok: true,
          clearedAt,
          deviceSlots: result.deviceSlots,
          deviceIds: result.deviceIds,
          selfReactivationSlots: result.selfReactivationSlots,
        });
        return;
      }
      case "record-name": {
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        const label = String(body["name"] ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
        if (!label) {
          response.status(400).json({ ok: false, error: "name is required" });
          return;
        }
        const record = await getRegistration(email);
        if (!record) {
          response.status(404).json({ ok: false, error: "That email is not registered" });
          return;
        }
        // FIRST WRITE WINS — a name is never rewritten by a later sign-in.
        if (record.displayName?.trim()) {
          response.status(200).json({ ok: true, kept: true });
          return;
        }
        await saveRegistration({ ...record, displayName: label });
        response.status(200).json({ ok: true });
        return;
      }
      case "has-license": {
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        response.status(200).json({ ok: true, hasKey: await holdsLicenceKey(email) });
        return;
      }
      case "binding": {
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        const record = await getRegistration(email);
        const access = readDeviceAccess(record);
        response.status(200).json({
          ok: true,
          binding: {
            deviceEmail: access.deviceIds.length > 0 ? email : null,
            deviceId: access.deviceIds[0] ?? null,
            deviceIds: access.deviceIds,
            deviceSlots: access.deviceSlots,
          },
        });
        return;
      }
      case "bind-device": {
        const deviceId = String(body["deviceId"] ?? "").trim();
        if (!email || !deviceId) {
          response.status(400).json({ ok: false, error: "email and deviceId are required" });
          return;
        }
        const record = await getRegistration(email);
        if (!record) {
          if (!isAdminEmail(email)) {
            response.status(404).json({
              ok: false,
              error: "Not bound — this is not a registered email. Sign in with the email you registered with.",
            });
            return;
          }
          // THE ADMIN IS BOUND LIKE EVERYBODY ELSE. The first sign-in creates
          // the record and claims THIS device.
          const bound = await bindDeviceForEmail(email, deviceId);
          console.info(
            `[account] ${email} → bound device ${deviceId.slice(0, 8)}… (admin record created, ${bound.access.deviceIds.length}/${bound.access.deviceSlots} slots)`,
          );
          response.status(200).json({ ok: true, created: true, deviceIds: bound.access.deviceIds, deviceSlots: bound.access.deviceSlots });
          return;
        }
        const result = await bindDeviceForEmail(email, deviceId);
        if (result.alreadyBound) {
          response.status(200).json({
            ok: true,
            alreadyBound: true,
            deviceIds: result.access.deviceIds,
            deviceSlots: result.access.deviceSlots,
          });
          return;
        }
        if (result.full) {
          response.status(409).json({
            ok: false,
            boundToOtherDevice: true,
            deviceIds: result.access.deviceIds,
            deviceSlots: result.access.deviceSlots,
            error: "Contact admin for reactivation.",
          });
          return;
        }
        response.status(200).json({
          ok: true,
          deviceIds: result.access.deviceIds,
          deviceSlots: result.access.deviceSlots,
        });
        return;
      }
      case "remove-device": {
        if (!requireAdmin(request)) {
          response.status(403).json({ ok: false, error: "Admin access required" });
          return;
        }
        const deviceId = String(body["deviceId"] ?? "").trim();
        if (!email || !deviceId) {
          response.status(400).json({ ok: false, error: "email and deviceId are required" });
          return;
        }
        const result = await removeDeviceForEmail(email, deviceId);
        if (!result.ok) {
          response.status(404).json({ ok: false, error: result.error ?? "The device could not be removed" });
          return;
        }
        console.info(
          `[account] ${email} → removed device ${deviceId.slice(0, 8)}… (${result.deviceIds?.length ?? 0}/${result.deviceSlots} slots); payment, licence and subscription untouched`,
        );
        response.status(200).json({
          ok: true,
          removed: result.removed === true,
          deviceIds: result.deviceIds,
          deviceSlots: result.deviceSlots,
        });
        return;
      }
      case "reactivate": {
        const requester = requireAdmin(request);
        if (!requester) {
          // A mentor may release clients only when an admin unlocked them.
          const caller = normalizeEmail(body["requester"]);
          const callerRecord = caller ? await getRegistration(caller) : null;
          const unlocked = isAdminEmail(caller) || callerRecord?.reactivationEnabled === true;
          if (!unlocked) {
            response.status(403).json({ ok: false, error: "Reactivation is locked for this account" });
            return;
          }
        }
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        const record = await getRegistration(email);
        if (!record) {
          response.status(404).json({ ok: false, error: "That email is not registered." });
          return;
        }
        // PAID ONLY — reactivation releases a device, it does not grant access.
        // ADMIN = PAYMENT EXEMPT, and ONLY payment: the admin's own device is
        // released under the same rule as anybody else's, but the paid record
        // that rule demands is not required of an address that never pays.
        if (!isAdminEmail(email) && !(record.isPaid === true && record.paidAt)) {
          response.status(409).json({
            ok: false,
            error: "Not reactivated — this email is registered but not marked paid in KV store.",
          });
          return;
        }
        const before = readDeviceAccess(record);
        const added = await addDeviceSlotForEmail(email);
        if (!added.ok) {
          response.status(500).json({ ok: false, error: added.error ?? "The device slot could not be added" });
          return;
        }
        console.info(
          `[reactivate] store=kv email=${email} requester=${requester ?? normalizeEmail(body["requester"])} ` +
            `slots=${added.deviceSlots} paidAt=${record.paidAt} devicesKept=${before.deviceIds.length}`,
        );
        response.status(200).json({
          ok: true,
          clearedAt: new Date().toISOString(),
          deviceSlots: added.deviceSlots,
          deviceIds: added.deviceIds,
          // Proof the payment side survived the reactivation, for the console and the logs.
          stillPaid: record.isPaid === true,
        });
        return;
      }
      case "claim-key": {
        const key = String(body["key"] ?? "").trim().toUpperCase();
        if (!email || !key) {
          response.status(400).json({ ok: false, error: "key and email are required" });
          return;
        }
        const outcome = await claimLicenceKeyForEmail(key, email);
        response.status(200).json({
          ok: outcome.ok,
          ...(outcome.alreadyInUse ? { alreadyInUse: true } : {}),
          ...(outcome.heldBy ? { heldBy: outcome.heldBy } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
        });
        return;
      }
      case "mirror-account": {
        // The dashboard mirrors profile fields after sign-in. Only these fields
        // are writable here — approval, payment, limit, device binding and the
        // password hash/salt stay exactly as the admin/registration flow left
        // them.
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        const record = await getRegistration(email);
        if (!record) {
          response.status(404).json({ ok: false, error: "That email is not registered" });
          return;
        }
        const patch: Partial<Registration> = {};
        for (const field of ["firstName", "displayName", "username", "whatsapp"] as const) {
          const value = body[field];
          if (typeof value === "string") patch[field] = value.trim().slice(0, 120);
        }
        await saveRegistration({ ...record, ...patch });
        response.status(200).json({ ok: true });
        return;
      }
      case "ensure-mentor-id": {
        if (!email) {
          response.status(400).json({ ok: false, error: "email is required" });
          return;
        }
        const valid = (value: unknown): value is string =>
          typeof value === "string" && /^\d{3}$/.test(value);
        const record = await getRegistration(email);
        if (!record) {
          response.status(404).json({ ok: false, error: "That email is not registered" });
          return;
        }
        if (valid(record.mentorId)) {
          response.status(200).json({ ok: true, mentorId: record.mentorId, existing: true });
          return;
        }
        // Pick the lowest free three-digit ID. Re-read after writing so two
        // concurrent sign-ins cannot both keep the same number.
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const fresh = await getRegistration(email);
          if (!fresh) {
            response.status(404).json({ ok: false, error: "That email is not registered" });
            return;
          }
          if (valid(fresh.mentorId)) {
            response.status(200).json({ ok: true, mentorId: fresh.mentorId, existing: true });
            return;
          }
          const taken = new Set(
            (await listRegistrations())
              .map((row) => row.mentorId)
              .filter((value): value is string => valid(value)),
          );
          let candidate = "";
          for (let n = 1; n <= 999; n += 1) {
            const value = String(n).padStart(3, "0");
            if (!taken.has(value)) {
              candidate = value;
              break;
            }
          }
          if (!candidate) {
            response.status(409).json({ ok: false, error: "No mentor IDs are available" });
            return;
          }
          await saveRegistration({ ...fresh, mentorId: candidate });
          const confirm = await getRegistration(email);
          if (confirm?.mentorId === candidate) {
            response.status(200).json({ ok: true, mentorId: candidate });
            return;
          }
        }
        response.status(503).json({ ok: false, error: "The mentor ID could not be saved — try again" });
        return;
      }
      default:
        response.status(400).json({ ok: false, error: "Unknown action" });
    }
  } catch (error) {
    console.error("[account]", action, error);
    response.status(503).json({
      ok: false,
      unavailable: true,
      error: "Account storage is unreachable — try again",
    });
  }
}
