/**
 * POST /api/device-binding — the allowed-device rule, server-side.
 *
 * Each registration holds a list of allowed devices (`deviceIds[]`) and a slot
 * count (`deviceSlots`). A paid account starts with 1 slot; an admin
 * reactivation adds 1 slot and never removes a bound device.
 *
 * ACTIONS
 *   read → { ok, bound, deviceId, deviceIds, deviceSlots, thisDevice, hasFreeSlot, boundToOtherDevice }
 *   bind → { ok, bound, deviceId, deviceIds, deviceSlots, boundToOtherDevice }
 *
 * `bind` rules, in order:
 *   • this device is already in the list → allow,
 *   • a free slot exists              → add this device and allow,
 *   • every slot is taken             → refuse with "Contact admin for reactivation".
 *
 * `bind` NEVER removes an existing device. Store failures answer 503 with
 * `unavailable: true` and an error, never "unbound".
 */
import {
  bindDeviceForEmail,
  getRegistration,
  normalizeEmail,
  readDeviceAccess,
  storeConfigured,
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
  const deviceId = typeof input["deviceId"] === "string" ? input["deviceId"].trim() : "";
  const action = input["action"] === "bind" ? "bind" : "read";

  if (!EMAIL_RE.test(email)) {
    response.status(400).json({ ok: false, error: "a valid email is required" });
    return;
  }
  if (action === "bind" && !deviceId) {
    response.status(400).json({ ok: false, error: "deviceId is required to bind" });
    return;
  }
  if (!storeConfigured()) {
    // UNCONFIGURED, NOT UNBOUND — the caller must be able to tell the two apart
    // so an unreadable store can never be mistaken for "nobody owns this".
    response.status(503).json({ ok: false, unavailable: true, error: "Device storage is not configured" });
    return;
  }

  try {
    if (action === "read") {
      const record = await getRegistration(email);
      const access = readDeviceAccess(record);
      const thisDevice = Boolean(deviceId && access.deviceIds.includes(deviceId));
      const bound = access.deviceIds.length > 0;
      const hasFreeSlot = access.deviceIds.length < access.deviceSlots;
      console.info(
        `[device-binding] ${email} → read: ${
          !bound ? "unbound" : thisDevice ? "this device" : hasFreeSlot ? "free slot" : "another device"
        } (${access.deviceIds.length}/${access.deviceSlots} slots)`,
      );
      response.status(200).json({
        ok: true,
        bound,
        deviceId: access.deviceIds[0] ?? null,
        deviceIds: access.deviceIds,
        deviceSlots: access.deviceSlots,
        thisDevice,
        hasFreeSlot,
        boundToOtherDevice: bound && !thisDevice && !hasFreeSlot,
      });
      return;
    }

    const result = await bindDeviceForEmail(email, deviceId);
    if (!result.ok && result.full) {
      console.warn(
        `[device-binding] ${email} → bind REFUSED: all ${result.access.deviceSlots} slot(s) are taken`,
      );
      response.status(200).json({
        ok: false,
        bound: true,
        deviceId: result.access.deviceIds[0] ?? null,
        deviceIds: result.access.deviceIds,
        deviceSlots: result.access.deviceSlots,
        boundToOtherDevice: true,
        error: "Contact admin for reactivation.",
      });
      return;
    }
    if (result.alreadyBound) {
      response.status(200).json({
        ok: true,
        bound: true,
        alreadyBound: true,
        deviceId: result.access.deviceIds[0] ?? null,
        deviceIds: result.access.deviceIds,
        deviceSlots: result.access.deviceSlots,
        boundToOtherDevice: false,
      });
      return;
    }
    console.info(
      `[device-binding] ${email} → bound device ${deviceId.slice(0, 8)}… (${result.access.deviceIds.length}/${result.access.deviceSlots} slots)`,
    );
    response.status(200).json({
      ok: true,
      bound: true,
      deviceId: result.access.deviceIds[0] ?? null,
      deviceIds: result.access.deviceIds,
      deviceSlots: result.access.deviceSlots,
      boundToOtherDevice: false,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[device-binding] ${email} → ${action} failed: ${detail}`);
    response.status(503).json({ ok: false, unavailable: true, error: `Device storage error: ${detail}` });
  }
}
