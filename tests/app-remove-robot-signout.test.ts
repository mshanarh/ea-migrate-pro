import { beforeEach, describe, expect, it, vi } from "vitest";

const APP_STORE_KEY = "eamp.app.v3";
const PORTAL_STORE_KEY = "eamp.store.v1";
const EMAIL = "client@example.com";

describe("removing a bot from the app", () => {
  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
    window.localStorage.setItem("eamp.access-epoch.v1", "99");
    window.localStorage.setItem(
      APP_STORE_KEY,
      JSON.stringify({
        email: EMAIL,
        activeRobotId: "robot-1",
        robots: [
          { id: "robot-1", name: "Removed EA", key: "EMP-AAAA-BBBB-CCCC", symbols: [], pairs: [], running: false },
          { id: "robot-2", name: "Kept EA", key: "EMP-DDDD-EEEE-FFFF", symbols: [], pairs: [], running: false },
        ],
      }),
    );
    window.localStorage.setItem("eamp.pending-license", EMAIL);
    window.localStorage.setItem(
      PORTAL_STORE_KEY,
      JSON.stringify({ deviceBindings: [{ email: EMAIL, deviceId: "device-1", boundAt: "2026-01-01T00:00:00.000Z" }] }),
    );
  });

  it("removes the bot, signs out, clears the key-entry step, and preserves device binding", async () => {
    const store = await import("@/lib/app-store");
    const portalBefore = window.localStorage.getItem(PORTAL_STORE_KEY);

    store.removeRobotAndSignOut("robot-1");

    expect(store.getAppState().email).toBeNull();
    expect(store.getAppState().robots.map((robot) => robot.id)).toEqual(["robot-2"]);
    expect(store.getAppState().activeRobotId).toBe("robot-2");
    expect(window.localStorage.getItem("eamp.pending-license")).toBeNull();
    expect(window.localStorage.getItem(PORTAL_STORE_KEY)).toBe(portalBefore);
  });
});