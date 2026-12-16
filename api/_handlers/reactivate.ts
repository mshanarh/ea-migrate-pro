/**
 * POST /api/reactivate — add one device slot for a paid account, SERVER-SIDE.
 *
 * NEW RULE: each registration holds a list of allowed devices and a slot count.
 * A paid account starts with 1 slot. Every reactivation adds 1 slot and NEVER
 * removes a device that is already bound — the old phone stays signed in.
 *
 *   • payment flag (`isPaid`, `paidAt`)          → untouched
 *   • licence limit / licence keys               → untouched
 *   • subscription / approval state / EA config  → untouched
 *   • bound devices                              → untouched
 *
 * It is admin-only (the same addresses the console trusts), and it refuses an
 * email that is neither registered nor paid, so it can never be used to open
 * the door for an address that bought nothing.
 *
 * TOKEN: the caller charges ONE reactivation token, but only after this endpoint
 * says `ok: true` — the charge is never taken against a failed write.
 */
import {
  addDeviceSlotForEmail,
  getRegistration,
  isAdminEmail,
  kvRead,
  normalizeEmail,
  readDeviceAccess,
} from "./_registry.js";

type ApiRequest = {
  method?: string;
  body?: unknown;
};

type ApiResponse = {
  status(code: number): ApiResponse;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
};

function body(request: ApiRequest): Record<string, unknown> {
  if (typeof request.body === "string") {
    try {
      return JSON.parse(request.body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return request.body && typeof request.body === "object" ? (request.body as Record<string, unknown>) : {};
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");

  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    response.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }

  const input = body(request);
  const email = normalizeEmail(input["email"]);
  const admin = normalizeEmail(input["adminEmail"] ?? input["requester"]);

  if (!EMAIL_RE.test(email)) {
    response.status(400).json({ ok: false, error: "a valid email is required" });
    return;
  }
  if (!admin || !isAdminEmail(admin)) {
    console.warn(`[reactivate] refused: requester "${admin || "(missing)"}" is not an administrator`);
    response.status(200).json({ ok: false, error: "Only an administrator can reactivate accounts." });
    return;
  }

  try {
    const registration = await getRegistration(email);
    const kvLicences = Number(await kvRead(["SCARD", `eamp:license-by-client:${email}`])) || 0;
    const paid = registration?.isPaid === true || kvLicences > 0;
    const registered = Boolean(registration) || kvLicences > 0;

    console.info(
      `[reactivate] ${email} requested by ${admin} → registered=${registered ? "yes" : "no"} paid=${paid ? "yes" : "no"} ` +
        `devices=${registration ? readDeviceAccess(registration).deviceIds.length : 0}`,
    );

    if (!registered) {
      response.status(200).json({ ok: false, error: `Not reactivated — ${email} is not registered in any store.` });
      return;
    }
    if (!paid) {
      response.status(200).json({
        ok: false,
        error: `Not reactivated — ${email} is registered but not marked paid. Ask the platform admin to mark it paid first.`,
      });
      return;
    }

    // ONE MORE DEVICE SLOT — existing devices stay bound, nothing else changes.
    const added = await addDeviceSlotForEmail(email);
    if (!added.ok) {
      response.status(500).json({ ok: false, error: added.error ?? "The device slot could not be added" });
      return;
    }
    const clearedAt = new Date().toISOString();
    console.info(
      `[reactivate] ${email} → added 1 device slot (now ${added.deviceSlots}; devices kept: ${added.deviceIds?.length ?? 0}) at ${clearedAt}; payment, licence and subscription untouched`,
    );
    response.status(200).json({
      ok: true,
      clearedAt,
      deviceSlots: added.deviceSlots,
      deviceIds: added.deviceIds,
      previouslyBound: Boolean(added.deviceIds?.length),
      chargedTokens: 1,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[reactivate] ${email} → add slot FAILED: ${detail}`);
    response.status(503).json({
      ok: false,
      unavailable: true,
      error: `Device storage error: ${detail}`,
    });
  }
}
