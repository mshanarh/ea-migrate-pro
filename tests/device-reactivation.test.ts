/**
 * DEVICE REACTIVATION — slots, not "already used".
 *
 * A reactivation adds a slot and keeps every existing device. A new phone must
 * be allowed to claim the free slot, while the old phone stays allowed too.
 * Only when every slot is full is the answer "Contact admin for reactivation."
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type RecordRow = { email: string; deviceIds: string[]; deviceSlots: number };

const store = vi.hoisted(() => ({ records: new Map<string, RecordRow>() }));

vi.mock("../api/_handlers/_registry.js", () => {
  const readDeviceAccess = (record: RecordRow | null) =>
    record
      ? { deviceIds: [...record.deviceIds], deviceSlots: Math.max(1, record.deviceSlots) }
      : { deviceIds: [], deviceSlots: 1 };
  const bindDeviceForEmail = async (email: string, deviceId: string) => {
    const record = store.records.get(email) ?? null;
    if (!record) {
      const next: RecordRow = { email, deviceIds: [deviceId], deviceSlots: 1 };
      store.records.set(email, next);
      return { ok: true, alreadyBound: false, full: false, access: readDeviceAccess(next) };
    }
    const access = readDeviceAccess(record);
    if (access.deviceIds.includes(deviceId)) {
      return { ok: true, alreadyBound: true, full: false, access };
    }
    if (access.deviceIds.length >= access.deviceSlots) {
      return { ok: false, alreadyBound: false, full: true, access };
    }
    const next: RecordRow = {
      email,
      deviceIds: [...access.deviceIds, deviceId],
      deviceSlots: access.deviceSlots,
    };
    store.records.set(email, next);
    return { ok: true, alreadyBound: false, full: false, access: readDeviceAccess(next) };
  };
  return {
    storeConfigured: () => true,
    normalizeEmail: (value: unknown) => String(value ?? "").trim().toLowerCase(),
    getRegistration: async (email: string) => store.records.get(email) ?? null,
    readDeviceAccess,
    bindDeviceForEmail,
  };
});

const { default: handler } = await import("../api/_handlers/device-binding");

async function call(body: Record<string, unknown>) {
  const reply = { status: 0, body: {} as Record<string, unknown> };
  const response = {
    status(code: number) {
      reply.status = code;
      return response;
    },
    json(payload: unknown) {
      reply.body = payload as Record<string, unknown>;
    },
    setHeader() {
      /* no-op */
    },
  };
  await handler({ method: "POST", body: JSON.stringify(body) }, response as never);
  return reply;
}

const EMAIL = "client@example.com";
const PHONE_A = "phone-a";
const PHONE_B = "phone-b";

beforeEach(() => {
  store.records.clear();
});

describe("device-binding after admin reactivation", () => {
  it("allows phone B after a slot is added and keeps phone A allowed", async () => {
    // Account starts with 1 slot bound on phone A.
    await call({ action: "bind", email: EMAIL, deviceId: PHONE_A });

    // Phone B is refused while all slots are full.
    const refused = await call({ action: "bind", email: EMAIL, deviceId: PHONE_B });
    expect(refused.status).toBe(200);
    expect(refused.body.ok).toBe(false);
    expect(refused.body.boundToOtherDevice).toBe(true);
    expect(refused.body.error).toBe("Contact admin for reactivation.");

    // Admin reactivates: add one slot, keep existing device.
    const row = store.records.get(EMAIL)!;
    row.deviceSlots += 1;

    // Read now reports a free slot to phone B.
    const read = await call({ action: "read", email: EMAIL, deviceId: PHONE_B });
    expect(read.body.thisDevice).toBe(false);
    expect(read.body.hasFreeSlot).toBe(true);
    expect(read.body.boundToOtherDevice).toBe(false);

    // Phone B binds the free slot.
    const bound = await call({ action: "bind", email: EMAIL, deviceId: PHONE_B });
    expect(bound.body.ok).toBe(true);
    expect(store.records.get(EMAIL)!.deviceIds).toEqual([PHONE_A, PHONE_B]);

    // Phone A still works.
    const phoneA = await call({ action: "bind", email: EMAIL, deviceId: PHONE_A });
    expect(phoneA.body.ok).toBe(true);
    const readA = await call({ action: "read", email: EMAIL, deviceId: PHONE_A });
    expect(readA.body.thisDevice).toBe(true);
    expect(readA.body.boundToOtherDevice).toBe(false);
  });
});
