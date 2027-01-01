import { useSyncExternalStore } from "react";
import { bindEmailToDevice, markEmailPaid, paymentStatusForEmail } from "@/lib/auth-store";
import { travelSizedImage, travelSizedVideo } from "@/lib/media-store";
import { START } from "@/lib/startup-timing";
import { ALREADY_IN_USE, claimKeyWithoutServer } from "@/lib/license-lock";
import { claimLicenseKeyFor } from "@/lib/activation-client";
import { lookupLicenseInKv } from "@/lib/license-cloud";

/**
 * WHERE "GO PAY" LANDS — the app's own pay screen, not an external checkout.
 *
 * Payment is a Standard Bank transfer now, and the plan chooser on
 * /app/login?pay=1 is where the account details and both prices live. Keeping
 * this as an in-app path also means no provider URL can go stale or be
 * replaced by hand.
 */
export const PAY_SCREEN_URL = "/app/login?pay=1";

/**
 * LEAVE FOR THE PAY SCREEN — a plain document navigation, deliberately NOT a
 * router redirect.
 *
 * `location.replace` is honoured by every container that allows navigating at
 * all (browser tab, Android WebView, PWA), and it replaces the current entry
 * so an unpaid visitor cannot tap Back into a screen they were just ejected
 * from.
 */
export function leaveForCheckout(): void {
  if (typeof window === "undefined") return;
  try {
    window.location.replace(PAY_SCREEN_URL);
  } catch {
    // A container that refuses to navigate keeps the caller where they are;
    // the route guard ejects them on the next navigation anyway.
  }
}

/**
 * Route-guard outcome from the app access rules (same gates the /app login
 * view enforces): an unsigned-in visitor goes to the app login, an unpaid
 * email goes to checkout, and paid/admin emails pass through.
 */
/**
 * `retry` = a paid-record source could not be READ. It is not a refusal, so
 * callers answer it with the plain retry line — never the plan chooser.
 */
export type AppAccessCheck = {
  action: "pass" | "signin" | "pay" | "deactivate" | "retry";
  message?: string;
};

/**
 * LEGACY route guard — now a FAIL-CLOSED wrapper over the cloud gate.
 *
 * This used to decide from the LOCAL store alone (`paymentStatusForEmail`),
 * which was the bypass: a forged or remembered local record said "paid" and
 * the app opened for somebody who had never paid. Mentor approval is not
 * payment either, so no local signal may decide this.
 *
 * Every answer now comes from `requireVerifiedAccess`, which is
 * cloud-authoritative and never consults mentor approval:
 *
 *   platform owner / users.is_admin  → pass
 *   users.is_paid                    → pass
 *   license_keys row for this email  → pass
 *   Whop membership (server-side)    → pass
 *   anything else                    → signin / pay — the app does NOT open
 *
 * The import is DYNAMIC because payment-gate imports THIS module for
 * `getDeviceId` and `appSignOut`; a static import would close that cycle at
 * module-init time (the Android WebView bundle crashes on exactly that).
 */
export async function requireAppAccess(email: string | null): Promise<AppAccessCheck> {
  const { requireVerifiedAccess } = await import("@/lib/payment-gate");
  return requireVerifiedAccess(email);
}

/** Non-hook snapshot of the app state — safe inside route beforeLoad guards. */
export function getAppState(): AppState {
  load();
  return state;
}

export type Robot = {
  id: string;
  name: string;
  version?: string;
  key: string;
  symbols: string[];
  pairs?: PairSetting[];
  image?: string;
  video?: string;
  eaId?: string;
  running: boolean;
  /**
   * WHEN the symbol list last came from the SERVER, and whether that last
   * fetch failed. The symbols themselves are no longer frozen at activation:
   * they are refreshed by license key (see refreshRobotConfigs), so the local
   * copy is only an offline fallback and is labelled with its date.
   */
  configUpdatedAt?: string;
  configStale?: boolean;
};

export type PairSetting = {
  symbol: string;
  lotSize: string;
  maxTrades: string;
  /** Trade-direction filter for this pair — BOTH by default. */
  direction?: "BOTH" | "BUY" | "SELL";
};

/**
 * SYMBOL SPELLING — the portal's exact case wins.
 *
 * A broker's symbol name is case-sensitive (Exness lists BTCUSDm/XAUUSDm, not
 * BTCUSDM/XAUUSDM), so a saved pair is matched case-insensitively against the
 * EA's own portal list and rewritten with the portal's spelling. Only a symbol
 * the EA does not list keeps whatever it already had.
 */
export function canonicalEaSymbol(symbol: string, eaSymbols: readonly string[] | undefined | null): string {
  const clean = symbol.trim();
  if (!clean) return clean;
  const match = (eaSymbols ?? []).find((candidate) => candidate.trim().toUpperCase() === clean.toUpperCase());
  return match ? match.trim() : clean;
}

export type MtAccount = {
  platform: "MT5";
  broker: string;
  server: string;
  accountType: string;
  loginId: string;
  /** The broker's own name from MT5's account_info (`company`). Absent until verified. */
  company?: string;
  /** The user's own MetaApi account id (created under the platform token). */
  mcAccountId?: string;
  /** MetaApi region returned at connect time (used to pick the trade API host). */
  environment?: string;
  /** live or demo — detected from the broker server name (demo/trial servers). */
  kind?: "live" | "demo";
};

export type AppSettings = {
  background: string;
  backgroundEnabled: boolean;
  interfaceStyle: string;
  font: string;
  accent: number;
  accentColor: string;
  brandName: string;
  lotSize: string;
};

export type AppState = {
  email: string | null;
  activeRobotId: string | null;
  robots: Robot[];
  mt: MtAccount | null;
  settings: AppSettings;
};

const KEY = "eamp.app.v3";
const LEGACY_KEYS = ["eamp.app.v1", "eamp.app.v2"];

/**
 * GLOBAL ACCESS RESET — the access epoch. Bump this number to sign EVERY
 * device out of the app on its very next route change (admins included —
 * they are not exempt). The number the device saw last is remembered in
 * localStorage; when the code ships a higher one, the local session is
 * wiped ONCE. Anyone may sign back in afterwards — but sign-in runs the
 * cloud gate again, so only emails the database actually unlocks get in.
 * All Supabase rows (users, license_keys) are PRESERVED by this reset.
 */
const ACCESS_EPOCH = 3;
const EPOCH_KEY = "eamp.access-epoch.v1";

/** True exactly once per device per epoch bump — consumed at load(). */
function consumeAccessEpochKick(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const seen = Number(window.localStorage.getItem(EPOCH_KEY) ?? "1");
    if (seen >= ACCESS_EPOCH) return false;
    window.localStorage.setItem(EPOCH_KEY, String(ACCESS_EPOCH));
    return true;
  } catch {
    return false;
  }
}

const INTERFACE_STYLE_IDS = new Set([
  "crimson_navigator",
  "navigator_plus",
  "pablo_crimson",
  "pablo_elite",
  "quantum_blue",
  "darkweb_ai",
  "supreme_equinox",
  "ultron_mega",
  "ea_cloud",
  "apex_sniper",
  "APEX SNIPER",
  "unlimited_bull",
  "UNLIMITED BULL",
  "neon_vice",
  "NEON VICE",
]);

const initial: AppState = {
  email: null,
  activeRobotId: null,
  robots: [],
  mt: null,
  settings: { background: "Neon Grid", backgroundEnabled: true, interfaceStyle: "crimson_navigator", font: "Inter", accent: 60, accentColor: "#FF3B3B", brandName: "EA Migrate", lotSize: "0.01" },
};

let state: AppState = initial;
let loaded = false;
const listeners = new Set<() => void>();
const bootLog = (step: string) => {
  const ms = Date.now() - bootTiming.last;
  console.log(`[boot] ${step}: ${ms}ms`);
  bootTiming.last = Date.now();
};
const bootTiming = { start: Date.now(), last: Date.now() };

const LAYOUT_ALIASES: Record<string, string> = {
  Prime: "navigator_plus",
  Custom: "crimson_navigator",
  "Neuro Scalper": "darkweb_ai",
  "Prime Pro": "pablo_elite",
  layout_orange: "crimson_navigator",
  layout_blue: "quantum_blue",
  layout_green: "ea_cloud",
  layout_sniper_circle: "crimson_navigator",
  layout_sniper_full: "navigator_plus",
  layout_sniper_vertical: "pablo_elite",
  // Apex Sniper is stored as `apex_sniper`; the display name is accepted too so
  // a record written from the Settings label still loads the right layout.
  "APEX SNIPER": "apex_sniper",
  apex_sniper: "apex_sniper",
  // Unlimited Bull keeps its full name as the stored id (it is a theme id as
  // well as a layout); the alias accepts the same name from older records.
  "UNLIMITED BULL": "UNLIMITED BULL",
  unlimited_bull: "UNLIMITED BULL",
  // Neon Vice is stored under its display name; accept the snake_case alias
  // from older records as well.
  "NEON VICE": "NEON VICE",
  neon_vice: "NEON VICE",
};function load() {
  bootLog("load-start");
  START.start("app-store-load-start");
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  // The epoch kick runs BEFORE the saved state is read: a bumped epoch must
  // not just clear the email but also drop the stale robot/binding records
  // that belonged to the kicked session.
  bootLog("epoch-kick");
  const epochKick = consumeAccessEpochKick();
  try {
    LEGACY_KEYS.forEach((legacy) => window.localStorage.removeItem(legacy));
    // Read independent localStorage entries — these are all synchronous browser
    // API calls, so we read them all in one pass rather than sequentially.
    // The individual getItem calls are fast, but reading them together makes the
    // intent clear and avoids any hidden ordering dependency.
    const raw = window.localStorage.getItem(KEY);
    const savedLayout = window.localStorage.getItem("layout");
    const savedThemeColor = window.localStorage.getItem("themeColor");
    if (raw) {
      const saved = JSON.parse(raw) as Partial<AppState>;
      state = {
        ...initial,
        ...saved,
        activeRobotId: saved.activeRobotId ?? initial.activeRobotId,
      robots: Array.isArray(saved.robots)
        ? saved.robots.map((robot) => ({
          ...robot,
          symbols: Array.isArray(robot.symbols) ? robot.symbols : [],
          // Only restore pairs when this robot actually has configured
          // symbols. robots created with pairs: [] (nothing configured
          // yet) must NOT re-seed every EA symbol into Allowed Quotes on
          // load — those symbols stay under Selected Quotes until the
          // user presses Configure.
          pairs: Array.isArray(robot.pairs) && robot.pairs.length > 0
            ? robot.pairs.map((pair) => ({
              // Pairs saved by older builds were uppercased — restore the
              // portal's spelling so the symbol reads exactly as the EA
              // lists it (comparison stays case-insensitive).
              symbol:
                typeof pair?.symbol === "string"
                  ? canonicalEaSymbol(pair.symbol, Array.isArray(robot.symbols) ? robot.symbols : [])
                  : "",
              lotSize: typeof pair?.lotSize === "string" && pair.lotSize ? pair.lotSize : "0.01",
              maxTrades: typeof pair?.maxTrades === "string" && pair.maxTrades ? pair.maxTrades : "0",
            })).filter((pair) => pair.symbol)
            : [],
        }))
        : initial.robots,
        settings: { ...initial.settings, ...(saved.settings ?? {}), backgroundEnabled: saved.settings?.backgroundEnabled ?? true },
      };
    }
    const requestedLayout = savedLayout || state.settings.interfaceStyle;
    const aliasedLayout = LAYOUT_ALIASES[requestedLayout];
    const selectedLayout = INTERFACE_STYLE_IDS.has(requestedLayout)
      ? requestedLayout
      : aliasedLayout && INTERFACE_STYLE_IDS.has(aliasedLayout)
        ? aliasedLayout
        : initial.settings.interfaceStyle;
    state = { ...state, settings: { ...state.settings, interfaceStyle: selectedLayout, accentColor: savedThemeColor || state.settings.accentColor || initial.settings.accentColor } };    } catch {
    bootLog("state-restore-error");
    /* ignore */
  }
  bootLog("state-restore-done");
  START.start("app-store-load-end");
  if (epochKick) {

    // Sign everyone out locally — the cloud gate on the next route decides
    // who gets back in (unpaid emails are sent to checkout, not the app).
    state = { ...initial, settings: state.settings };
    persist();
  }
}


function persist() {
  if (typeof window !== "undefined") {
    // A quota failure (a huge robot picture, for instance) used to throw out
    // of persist() BEFORE the listeners fired — the UI froze on stale state
    // AND nothing was saved. Guard the save, always notify.
    try {
      window.localStorage.setItem(KEY, JSON.stringify(state));
    } catch (error) {
      console.warn("[app-store] state save failed (storage full?) — kept in memory only", error);
    }
    try {
      window.localStorage.setItem("layout", state.settings.interfaceStyle);
      window.localStorage.setItem("themeColor", state.settings.accentColor);
    } catch {
      /* cosmetic keys — never worth breaking the app over */
    }
  }
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  load();
  listeners.add(l);
  return () => listeners.delete(l);
}

const serverSnapshot = initial;

export function useAppState() {
  return useSyncExternalStore(
    subscribe,
    () => {
      load();
      return state;
    },
    () => serverSnapshot,
  );
}

export function getDeviceId() {
  if (typeof window === "undefined") return "server";
  const key = "eamp.device.id";
  const saved = window.localStorage.getItem(key);
  if (saved) return saved;
  const generated = "device-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  window.localStorage.setItem(key, generated);
  return generated;
}

/**
 * Restore everything a user had on another device/deployment, straight from
 * the shared cloud store: robots rebuilt from their active license keys (with
 * the EA's live name/symbols/image/video), the MT5 connection memory, and
 * payment memory (an active license already proves payment — no second Whop
 * charge for the same EA).
 */
export async function restoreRobotsFromCloud(): Promise<{ robots: number; mt5: boolean }> {
  load();
  if (typeof window === "undefined" || !state.email) return { robots: 0, mt5: false };
  const email = state.email;
  const { syncRestoreLicenses, syncGetMt5Account } = await import("@/lib/account-sync.server");
  const [licenseResult, mt5Result] = await Promise.allSettled([
    syncRestoreLicenses({ data: { email } }),
    syncGetMt5Account({ data: { userId: email } }),
  ]);

  let restoredCount = 0;
  if (licenseResult.status === "fulfilled" && licenseResult.value.enabled) {
    const robots: Robot[] = [];
    for (const license of licenseResult.value.licenses) {
      const clean = license.key.trim().toUpperCase().replace(/\s+/g, "");
      if (!clean || robots.some((robot) => robot.key === clean)) continue;
      // Paused or expired keys restore, but the home screen shows them via the
      // license state — robots only come from active licenses.
      if (!license.active) continue;
      if (license.expiresAt && new Date(license.expiresAt).getTime() <= Date.now()) continue;
      robots.push({
        id: "r-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
        key: clean,
        name: license.eaName || "Private EA",
        symbols: license.symbols,
        // All symbols start under Selected Quotes. Only the symbol the user
        // configures is moved into pairs (Allowed Quotes) — press Configure.
        pairs: [],
        ...(license.eaId ? { eaId: license.eaId } : {}),
        ...(license.image ? { image: license.image } : {}),
        ...(license.video ? { video: license.video } : {}),
        running: false,
      });
      restoredCount += 1;
    }
    if (restoredCount > 0) {
      // Merge with anything already on this device, cloud robots taking
      // precedence by key, then keep existing local-only robots.
      const existing = state.robots.filter((robot) => !robots.some((fresh) => fresh.key === robot.key));
      state = { ...state, activeRobotId: state.activeRobotId ?? robots[0]?.id ?? null, robots: [...robots, ...existing] };
      persist();
    }
  }

  let mt5Restored = false;
  if (mt5Result.status === "fulfilled" && mt5Result.value.enabled && mt5Result.value.record && !state.mt) {
    const record = mt5Result.value.record;
    state = {
      ...state,
      mt: {
        platform: "MT5",
        broker: record.broker,
        server: record.server,
        accountType: record.accountType,
        loginId: record.loginId,
        mcAccountId: record.mcAccountId,
        ...(record.environment ? { environment: record.environment } : {}),
        ...(record.kind === "demo" || record.kind === "live" ? { kind: record.kind } : {}),
      },
    };
    mt5Restored = true;
  }

  // An active license is itself proof of payment — restore payment memory so
  // the user is never charged twice for the same EA on a new deployment.
  //
  // Recorded as a LICENCE grant, not a platform payment: this device has seen a
  // key, not the ledger, so a later cloud "unpaid" for this email must not be
  // read as a payment the owner revoked (see PaymentSource in auth-store).
  if (restoredCount > 0 && state.email && paymentStatusForEmail(state.email) === "unpaid") {
    markEmailPaid(state.email, "license");
  }

  return { robots: restoredCount, mt5: mt5Restored };
}

export function appSignIn(email: string): { error?: string } {
  load();
  const clean = email.trim().toLowerCase();
  if (!clean) return { error: "Enter your email address." };
  // Device access is decided by the server device-binding check, never by the
  // local binding cache alone.
  if (paymentStatusForEmail(clean) === "admin") markEmailPaid(clean);
  state = { ...state, email: clean };
  persist();
  return {};
}

export function appSignOut() {
  load();
  state = { ...state, email: null };
  persist();
}

/**
 * ── THE PENDING LICENCE STEP ─────────────────────────────────────────────
 *
 * "I passed the code step with a paid email, the app asked for my licence key,
 * and then it threw me back to the first page." That is what these three
 * functions exist to stop.
 *
 * The licence form was pure in-memory state: it lived in `LicenseView`'s
 * parent component, so the moment the app was reopened — or the route simply
 * re-evaluated — the person was dropped on the email form again with no way
 * back except remembering to sign in and hope. On a phone (the Android/ios
 * wrapper, and a home-screen PWA) the app is closed and reopened constantly, so
 * this happened on every launch.
 *
 * The flag below records the ONE fact that must survive: this account has
 * proved its inbox and its payment, and has not yet entered a licence key.
 * While it is set, /app/login renders the licence form and NOTHING routes the
 * person away from it — see the guard in `src/routes/app.login.tsx`, plus the
 * redirects in `app.index.tsx` and `app.home.tsx`.
 *
 * It is NOT a permission: it grants nothing, and every route guard still
 * verifies against the cloud. It is cleared the moment a key activates (or the
 * person signs out / starts over), and it is gone when the app's data is
 * cleared — which is exactly the lifetime the person asked for: "it must stay
 * on that until I put a key, not unless I delete the app".
 */
const PENDING_LICENSE_KEY = "eamp.pending-license";

/** Remember that this account still owes a licence key. */
export function markPendingLicense(email: string): void {
  if (typeof window === "undefined") return;
  const clean = email.trim().toLowerCase();
  if (!clean) return;
  try {
    window.localStorage.setItem(PENDING_LICENSE_KEY, clean);
  } catch {
    /* private mode — the licence form is still reachable by signing in again */
  }
}

/** The email that still owes a licence key, or null. */
export function getPendingLicense(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const value = window.localStorage.getItem(PENDING_LICENSE_KEY);
    return value && value.trim() ? value.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

/** The key is in (or the person chose to start over) — stop holding the form. */
export function clearPendingLicense(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(PENDING_LICENSE_KEY);
  } catch {
    /* nothing to clear */
  }
}

/** True when this account must still enter a licence key before the app opens. */
export function hasPendingLicense(email: string | null | undefined): boolean {
  const pending = getPendingLicense();
  if (!pending) return false;
  const clean = (email ?? "").trim().toLowerCase();
  return !clean || clean === pending;
}

/**
 * Cloud license lookup — real users receive their key by EMAIL, which saves
 * it to Supabase `license_keys` (mentor portal + admin issuance). The mentor's
 * local store is only checked as a fallback for mentors activating on their
 * own device.
 */
async function findLicenseInCloud(
  key: string,
  email: string,
): Promise<{ error?: string; license?: { eaName?: string; expiry?: string }; ea?: Partial<Robot> } | null> {
  /**
   * UPSTASH KV FIRST — THE STORE KEYS ARE ISSUED INTO.
   *
   * The mentor's Generate License screen writes the key (its owner, its client,
   * its EA name, expiry, symbols and picture) into /api/licenses, which is
   * backed by KV. Resolving it from the SAME store is what makes a freshly
   * generated key activate: the Supabase tables this function used to read are
   * the ones that answer `exceed_egress_quota`, and a paid customer entering a
   * real key was told "That license key was not found".
   *
   * `found: false` is NOT a refusal — keys issued BEFORE this store existed
   * live only in Supabase, so it falls through to the legacy lookup below. A
   * key that is explicitly somebody else's (`wrongEmail`) IS final.
   */
  const kv = await lookupLicenseInKv(key, email);
  if (kv.enabled) {
    if (kv.wrongEmail) return { error: "That license key belongs to a different email." };
    if (kv.found && kv.license) {
      const record = kv.license;
      const eaName = record.eaName || undefined;
      return {
        license: {
          ...(eaName ? { eaName } : {}),
          ...(record.expiry ? { expiry: record.expiry } : {}),
        },
        ea: {
          ...(record.eaId ? { eaId: record.eaId } : {}),
          ...(eaName ? { name: eaName } : {}),
          symbols: record.symbols ?? [],
          ...(record.image ? { image: record.image } : {}),
        },
      };
    }
  }
  return null;
}

async function findSavedLicenseForEmail(key: string, email: string) {
  if (typeof window === "undefined") return { error: "License activation is only available in the app." };
  try {
    const raw = window.localStorage.getItem("eamp.store.v1");
    const store = raw ? JSON.parse(raw) : null;
    for (const account of store?.accounts ?? []) {
      const license = (account.licenses ?? []).find((item: { key?: string }) => item.key === key);
      if (!license) continue;
      if (!license.active) return { error: "That license key is paused." };
      if (license.expiresAt && new Date(license.expiresAt).getTime() <= Date.now()) return { error: "That license key has expired." };
      if (license.clientEmail && license.clientEmail.toLowerCase() !== email.toLowerCase()) return { error: "That license key belongs to a different email." };
      const ea = (account.eas ?? []).find((item: { id?: string }) => item.id === license.eaId);
      const robotName = ea?.name || license.robotName || license.expertAdvisor || license.name || "Private EA";
      return {
        license,
        ea: {
          eaId: ea?.id || license.eaId,
          name: robotName,
          version: ea?.version,
          symbols: ea?.symbols || license.symbols || [],
          image: ea?.image || license.image,
          video: ea?.video || license.video,
        },
      };
    }
    return { error: "That license key was not found. Confirm the key with your mentor and make sure it was issued to your email. If it is an older key, ask your mentor to re-issue it." };
  } catch {
    return { error: "That license key could not be checked. Please try again." };
  }
}

/**
 * Run the offline (anon-key) licence lock and shape its answer like
 * `activateKey`'s, so both locks read identically at the call site.
 */
async function claimKeyWithoutServerOrRefuse(key: string, email: string): Promise<{ error?: string }> {
  const outcome = await claimKeyWithoutServer(key, email);
  if (!outcome.ok) return { error: outcome.error };
  return {};
}

export async function activateKey(key: string): Promise<{ error?: string; robot?: Robot }> {
  load();
  // ADMIN LICENSE CAP — the dashboard's "maximum license keys" per user is
  // enforced HERE, at the one place a key turns into an active robot. The
  // count and the cap both come from the database, so a user cannot outrun
  // their allowance by reinstalling or switching devices. No cap set yet
  // (null) leaves the account's own limit rule in charge.
  try {
    const { getLicenseCapForEmail, countKeysForEmail } = await import("@/lib/admin-store");
    if (state.email) {
      const cap = await getLicenseCapForEmail(state.email);
      if (cap !== null) {
        const used = await countKeysForEmail(state.email);
        if (used >= cap) {
          return {
            error:
              cap === 0
                ? "You have no license keys available yet. Ask your admin to raise your key limit."
                : `You have used all ${cap} of your license keys. Ask your admin to raise your key limit.`,
          };
        }
      }
    }
  } catch {
    /* never block activation on a limit lookup failure */
  }
  // Tolerant normalisation: trim, uppercase and strip any spaces the user pasted.
  const clean = key.trim().toUpperCase().replace(/\s+/g, "");
  console.log("[key-activation] Checking key:", clean);
  // Format check: the current generator issues EMP-XXXX-XXXX-XXXX; older
  // legacy keys were EMP- + 12 chars. Both are accepted, any other shape is
  // rejected before it ever reaches the license lookup.
  const validFormat = /^EMP-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(clean) || /^EMP-[A-Z0-9]{12}$/.test(clean);
  if (!validFormat) {
    return { error: "That license key is invalid. It should look like EMP-XXXX-XXXX-XXXX (no spaces)." };
  }
  // ONE ACTIVATION, ONE KEY. A key that this device has already activated is
  // spent, and re-entering it is the same mistake as entering it on a second
  // phone: it says the same words the server lock says, so the rule is stated
  // once instead of twice with different phrasing.
  if (state.robots.some((robot) => robot.key === clean)) return { error: ALREADY_IN_USE };
  if (!state.email) return { error: "Sign in with your email before activating a key." };
  // Validate the key first, then enforce the one-device binding before creating a robot.
  // CLOUD FIRST — a license_keys row bound to this email IS proof of payment, so it
  // is resolved BEFORE the local payment gate (a fresh device is always locally
  // unpaid, which must never block a real key-holder). The local mentor-store
  // fallback only runs for emails with LOCAL proof of payment (verified Whop
  // return, admin-exempt, or the mentor's own device) — a forged local record
  // cannot survive the route guards, which verify against the cloud database.
  const cloud = await findLicenseInCloud(clean, state.email);
  let licenseResult: { error?: string; license?: { eaName?: string; expiry?: string }; ea?: Partial<Robot> };
  if (cloud?.license) {
    licenseResult = cloud;
  } else if (paymentStatusForEmail(state.email) === "unpaid") {
    // No cloud license and no local proof of payment — the gate holds.
    return { error: "Complete payment before activating your licence key." };
  } else {
    licenseResult = await findSavedLicenseForEmail(clean, state.email);
  }
  if (licenseResult.error) return { error: licenseResult.error };
  if (!licenseResult.license) return { error: "That license key was not found. Confirm the key with your mentor and make sure it was issued to your email. If it is an older key, ask your mentor to re-issue it." };
  /**
   * SINGLE USE — the key is locked to the FIRST phone that activates it.
   *
   * Placed AFTER the licence lookup (a key that was never issued must not be
   * locked to whoever typed it) and BEFORE the robot is built (nothing local
   * should exist for a key we are about to refuse).
   *
   * TWO LOCKS, IN ORDER, because this app ships two ways:
   *
   *   1. `/api/activation` — the strong one. The lock is written to
   *      `users.license_key`, the single activation column the public anon key
   *      cannot rewrite (verified live — UPDATE answers 42501), so a customer
   *      cannot release their own key.
   *   2. `claimKeyWithoutServer` — for a deployment with NO server at all. A
   *      key that cannot be claimed is a key nobody can use, so refusing every
   *      activation because there is nowhere to run the check would break the
   *      product outright. This keeps single-use enforced (insert-once row, see
   *      that file for the probed permissions and its one real weakness).
   *
   * A REFUSAL from either is final and uses the same words, so the app cannot
   * behave differently per deployment. Only "there is no server here" falls
   * through to the second lock; every other answer stands.
   */
  const lock = await claimLicenseKeyFor(state.email, clean);
  if (lock.status === "ok") {
    if (!lock.ok) return { error: lock.error ?? "That licence key could not be activated. Please try again." };
  } else {
    console.warn("[key-activation] no activation endpoint here — using the offline lock:", lock.error);
    /**
     * A REFUSAL from the offline lock ends the activation — same words as
     * the strong one, so the rule reads once. ITS SUCCESS MUST NOT.
     *
     * This used to be `return await claimKeyWithoutServerOrRefuse(...)`,
     * which handed `{}` straight back to the caller the moment the fallback
     * lock SUCCEEDED: the key was claimed, yet activation ended right there —
     * success toast, no robot, no paid mark, no cloud proof, and a home
     * screen with nothing in it. Success falls through to the device bind and
     * the robot build below, exactly like the strong lock's own success.
     */
    const fallback = await claimKeyWithoutServerOrRefuse(clean, state.email);
    if (fallback.error) return fallback;
  }
  const deviceResult = bindEmailToDevice(state.email, getDeviceId());
  if (deviceResult.error) return { error: deviceResult.error };
  const savedEa = licenseResult.ea;
  // The mentor's EA picture can be a multi-MB data URL — shrink it BEFORE it
  // enters the robot/localStorage or persist() hits the quota wall and the
  // picture (and every later save) silently fails.
  const robotImage = savedEa?.image ? await travelSizedImage(savedEa.image) : undefined;
  const symbols: string[] = savedEa?.symbols ?? [];
  const robot: Robot = {
    id: "r-" + Date.now(),
    key: clean,
    name: savedEa?.name || licenseResult.license.eaName || "Private EA",
    ...(savedEa?.version ? { version: savedEa.version } : {}),
    symbols,
    // Dated and marked STALE: this is the snapshot the licence carried at
    // activation, not a promise about the EA's current symbols. The server
    // refresh replaces it on the next screen load (see refreshRobotConfigs).
    configUpdatedAt: new Date().toISOString(),
    configStale: true,
    // All symbols start under Selected Quotes. Only the symbol the user
    // configures is moved into pairs (Allowed Quotes) — press Configure.
    pairs: [],
    ...(savedEa?.eaId ? { eaId: savedEa.eaId } : {}),
    ...(robotImage ? { image: robotImage } : {}),
    ...(savedEa?.video ? { video: savedEa.video } : {}),
    running: false,
  };
  if (typeof window !== "undefined") window.localStorage.setItem("robotName", robot.name);
  state = { ...state, activeRobotId: state.activeRobotId || robot.id, robots: [...state.robots, robot] };
  // A valid license key IS proof of payment — mark the email paid so the
  // app gate never bounces a freshly-activated user to checkout.
  //
  // RECORDED AS A LICENCE GRANT, NOT A PLATFORM PAYMENT. That distinction is
  // load-bearing at the door: the platform's ledger may legitimately hold no
  // subscription for a mentor's client, and the gate used to read the plain
  // local "paid" this line writes as "a payment the owner has since revoked" —
  // so the next check sent a customer who had just activated a key to "your
  // account was deactivated" and back to the sign-in form for their email and
  // another six-digit code.
  const activationEmail = state.email;
  if (activationEmail) markEmailPaid(activationEmail, "license");
  // CLOUD PROOF: claim the key on its license_keys row, set users.is_paid=true
  // and bind THIS device in the DATABASE. All three writes are independent —
  // run them IN PARALLEL so activation doesn't queue them one by one. All
  // fire before the redirect to /app/home because /app/home re-verifies
  // against the cloud. Fire-and-forget used to lose that race: the local
  // flag only lives in localStorage, so the gate still saw "unpaid" and
  // bounced the freshly-activated user to Whop checkout (the "activated my
  // key and got kicked out" bug).
  if (activationEmail) {
    const { recordKeyActivationInCloud } = await import("@/lib/portal-store");
    const proof = await recordKeyActivationInCloud(clean, activationEmail, getDeviceId());
    if (!proof.ok && proof.error) console.warn("[key-activation] cloud proof failed:", proof.error);
  }
  persist();
  return { robot };
}

export function setActiveRobot(id: string) {
  load();
  if (!state.robots.some((robot) => robot.id === id)) return;
  state = { ...state, activeRobotId: id };
  persist();
}

/**
 * Pull the mentor's latest EA data (symbols, image, video) into every activated
 * robot that came from that EA — so portal edits appear in the app immediately,
 * without the user re-activating. Existing per-pair settings are preserved for
 * symbols the EA still has; symbols the mentor removed are dropped.
 */
export async function syncRobotsFromPortal() {
  load();
  if (typeof window === "undefined" || state.robots.length === 0) return;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem("eamp.store.v1");
  } catch {
    return;
  }
  if (!raw) return;
  let changed = false;
  try {
    const store = JSON.parse(raw) as { accounts?: { eas?: { id?: string; name?: string; symbols?: string[]; image?: string; video?: string }[] }[] };
    const eas = (store.accounts ?? []).flatMap((account) => account.eas ?? []);
    if (eas.length === 0) return;
    const robots: Robot[] = [];
    for (const robot of state.robots) {
      const ea = eas.find((candidate) => candidate.id && candidate.id === robot.eaId);
      if (!ea) {
        robots.push(robot);
        continue;
      }
      const symbols = Array.isArray(ea.symbols) ? ea.symbols : [];
      const oldPairs = robot.pairs ?? [];
      // ALLOWED QUOTES ARE THE USER'S DECISION. A portal sync may only DROP a
      // pair whose symbol the mentor removed from the EA — it must never wipe
      // the list (it used to assign [], throwing away every symbol the user
      // had allowed on each sync) and never seed new ones in.
      const portalSymbolKeys = new Set(symbols.map((symbol) => symbol.trim().toUpperCase()));
      const pairs: PairSetting[] = oldPairs
        .filter((pair) => portalSymbolKeys.has(pair.symbol.trim().toUpperCase()))
        .map((pair) => ({ ...pair, symbol: canonicalEaSymbol(pair.symbol, symbols) }));
      const sameSymbols = symbols.length === robot.symbols.length && symbols.every((symbol, index) => symbol === robot.symbols[index]);
      const samePairs = pairs.length === oldPairs.length && pairs.every((pair, index) => pair === oldPairs[index]);
      if (sameSymbols && samePairs && ea.image === robot.image && ea.video === robot.video && (!ea.name || ea.name === robot.name)) {
        robots.push(robot);
        continue;
      }
      changed = true;
      // Shrink oversized pictures BEFORE they enter the robot — a raw photo
      // data URL blows the localStorage quota and the image never persists.
      const robotImage = ea.image ? await travelSizedImage(ea.image) : undefined;
      robots.push({
        ...robot,
        symbols,
        pairs,
        ...(robotImage ? { image: robotImage } : {}),
        ...(ea.video ? { video: ea.video } : {}),
        ...(ea.name ? { name: ea.name } : {}),
      });
    }
    if (!changed) return;
    state = { ...state, robots };
    persist();
  } catch {
    /* ignore malformed portal data */
  }
}

/**
 * CLOUD refresh of activated robots' media — the counterpart to
 * syncRobotsFromPortal (which only reads the LOCAL mentor store, empty on a
 * client's phone). Scans portal_accounts for licenses issued to the signed-in
 * email and pulls the mentor's live EA name/symbols/image/video into every
 * matching robot. This is what repaints a robot that was activated BEFORE
 * the activation path started carrying the picture — no re-activation needed.
 */
export async function syncRobotsFromCloudPortal(): Promise<number> {
  load();
  if (typeof window === "undefined" || !state.email || state.robots.length === 0) return 0;
  try {
    const { fetchEaConfigsInKv } = await import("@/lib/license-cloud");
    const answer = await fetchEaConfigsInKv(state.robots.map((robot) => robot.key));
    if (!answer.enabled || !answer.ok) return 0;
    const byKey = new Map(
      answer.configs.map((config) => [config.key.trim().toUpperCase(), config] as const),
    );
    let updated = 0;
    const robots = await Promise.all(
      state.robots.map(async (robot) => {
        const config = byKey.get(robot.key.trim().toUpperCase());
        if (!config) return robot;
        const symbols = config.symbols === null ? robot.symbols : config.symbols;
        const symbolKeys = new Set(symbols.map((symbol) => symbol.trim().toUpperCase()));
        const oldPairs = robot.pairs ?? [];
        const pairs = oldPairs
          .filter((pair) => symbolKeys.has(pair.symbol.trim().toUpperCase()))
          .map((pair) => ({ ...pair, symbol: canonicalEaSymbol(pair.symbol, symbols) }));
        const name = config.eaName || robot.name;
        const image = config.image ? await travelSizedImage(config.image) : robot.image;
        const video = config.video ? await travelSizedVideo(config.video) : robot.video;
        const sameSymbols =
          symbols.length === robot.symbols.length &&
          symbols.every((symbol, index) => symbol === robot.symbols[index]);
        const samePairs =
          pairs.length === oldPairs.length && pairs.every((pair, index) => pair === oldPairs[index]);
        if (
          sameSymbols &&
          samePairs &&
          name === robot.name &&
          image === robot.image &&
          video === robot.video
        ) {
          return robot;
        }
        updated += 1;
        return {
          ...robot,
          symbols,
          pairs,
          name,
          ...(image ? { image } : {}),
          ...(video ? { video } : {}),
        };
      }),
    );
    if (updated > 0) {
      state = { ...state, robots };
      persist();
    }
    return updated;
  } catch (error) {
    console.warn("[app-store] cloud robot sync failed", error);
    return 0;
  }
}

/**
 * THE LIVE EA CONFIG REFRESH — the fix for "my mentor added a symbol but I
 * only see it after a new key".
 *
 * The robot's symbol list is resolved from the SERVER by the licence key the
 * robot already holds (the same record the mentor portal writes when an EA is
 * saved). Calling this on the bot screen, Quotes and Scanner — and from the
 * refresh control / pull-to-refresh — makes the server the source of truth.
 *
 * FAILURE IS SHOWN, NOT HIDDEN: when the server cannot answer, the last known
 * list stays on the robot and `configStale` is set, so the UI can print the
 * "last updated" note instead of pretending the snapshot is current.
 */

/** One in-flight refresh shared by every screen that mounts at once. */
let configRefresh: Promise<{ ok: boolean; updated: number; at: string | null; error?: string }> | null = null;

export function refreshRobotConfigs(): Promise<{ ok: boolean; updated: number; at: string | null; error?: string }> {
  load();
  if (typeof window === "undefined") {
    return Promise.resolve({ ok: false, updated: 0, at: null, error: "not in a browser" });
  }
  if (state.robots.length === 0) {
    return Promise.resolve({ ok: true, updated: 0, at: null });
  }
  if (configRefresh) return configRefresh;

  const run = (async () => {
    const { fetchEaConfigsInKv } = await import("@/lib/license-cloud");
    const answer = await fetchEaConfigsInKv(state.robots.map((robot) => robot.key));

    if (!answer.enabled || !answer.ok) {
      // Keep every symbol we already have — an unreachable server must never
      // wipe the trader's Quotes — but mark it as an offline copy.
      state = {
        ...state,
        robots: state.robots.map((robot) => ({ ...robot, configStale: true })),
      };
      persist();
      return {
        ok: false,
        updated: 0,
        at: null,
        ...(answer.error ? { error: answer.error } : {}),
      };
    }

    const at = new Date().toISOString();
    const byKey = new Map(
      answer.configs.map((config) => [config.key.trim().toUpperCase(), config] as const),
    );
    let updated = 0;
    const robots = await Promise.all(
      state.robots.map(async (robot) => {
        const config = byKey.get(robot.key.trim().toUpperCase());
        if (!config) {
          // The server answered but holds no record for this key — the local
          // snapshot is all we have, so it stays and is marked stale.
          return robot.configStale ? robot : { ...robot, configStale: true };
        }
        // `null` = the record predates stored symbols (keep the known list);
        // `[]` = the mentor removed every symbol (drop them).
        const symbols = config.symbols === null ? robot.symbols : config.symbols;
        const symbolKeys = new Set(symbols.map((symbol) => symbol.trim().toUpperCase()));
        const oldPairs = robot.pairs ?? [];
        const pairs = oldPairs
          .filter((pair) => symbolKeys.has(pair.symbol.trim().toUpperCase()))
          // Rewrite an old uppercased spelling to the server's exact one.
          .map((pair) => ({ ...pair, symbol: canonicalEaSymbol(pair.symbol, symbols) }));
        const name = config.eaName || robot.name;
        const image = config.image ? await travelSizedImage(config.image) : robot.image;
        const sameSymbols =
          symbols.length === robot.symbols.length &&
          symbols.every((symbol, index) => symbol === robot.symbols[index]);
        const stamped = config.updatedAt || at;
        if (
          sameSymbols &&
          pairs.length === oldPairs.length &&
          name === robot.name &&
          image === robot.image &&
          robot.configUpdatedAt === stamped &&
          robot.configStale === false
        ) {
          return robot;
        }
        updated += 1;
        return {
          ...robot,
          symbols,
          pairs,
          name,
          ...(image ? { image } : {}),
          configUpdatedAt: stamped,
          configStale: false,
        };
      }),
    );
    state = { ...state, robots };
    persist();
    return { ok: true, updated, at };
  })();

  configRefresh = run;
  return run.finally(() => {
    configRefresh = null;
  });
}

export function setRobotPairs(id: string, pairs: PairSetting[]) {
  load();
  // The EA's portal list is the spelling authority — saved symbols keep its
  // exact case (BTCUSDm stays BTCUSDm), never a forced uppercase.
  const eaSymbols = state.robots.find((robot) => robot.id === id)?.symbols ?? [];
  const safePairs = pairs.filter((pair) => pair.symbol.trim()).map((pair) => ({
    symbol: canonicalEaSymbol(pair.symbol, eaSymbols),
    lotSize: pair.lotSize || "0.01",
    maxTrades: pair.maxTrades || "0",
    ...(pair.direction && pair.direction !== "BOTH" ? { direction: pair.direction } : {}),
  }));
  state = {
    ...state,
    robots: state.robots.map((robot) => robot.id === id ? { ...robot, pairs: safePairs } : robot),
  };
  persist();
}

export function toggleRobot(id: string) {
  load();
  state = {
    ...state,
    robots: state.robots.map((r) => (r.id === id ? { ...r, running: !r.running } : r)),
  };
  persist();
}

/**
 * STORE THE VIDEO THE SERVER RETURNED FOR THIS ROBOT'S KEY.
 *
 * Kept on the robot (an `idb-video:` reference or a small data/http URL) so the
 * play button, the card and the background layer all use it without asking the
 * server again — the bytes were already fetched by the per-key lookup.
 */
export function setRobotVideo(id: string, video: string) {
  load();
  const clean = video.trim();
  if (!clean) return;
  const robot = state.robots.find((candidate) => candidate.id === id);
  if (!robot || robot.video === clean) return;
  state = {
    ...state,
    robots: state.robots.map((candidate) =>
      candidate.id === id ? { ...candidate, video: clean } : candidate,
    ),
  };
  persist();
}

export function removeRobot(id: string) {

  load();
  const robots = state.robots.filter((r) => r.id !== id);
  state = { ...state, activeRobotId: state.activeRobotId === id ? (robots[0]?.id ?? null) : state.activeRobotId, robots };
  persist();
}

/** Remove the selected local bot, then end its app session without releasing its device binding. */
export function removeRobotAndSignOut(id: string) {
  load();
  const robots = state.robots.filter((robot) => robot.id !== id);
  state = {
    ...state,
    email: null,
    activeRobotId: state.activeRobotId === id ? (robots[0]?.id ?? null) : state.activeRobotId,
    robots,
  };
  clearPendingLicense();
  persist();
}

export function connectMt(mt: MtAccount) {
  load();
  state = { ...state, mt };
  persist();
}

export function disconnectMt() {
  load();
  state = { ...state, mt: null };
  // The device-held password (used for direct bridge execution) must not
  // outlive the saved MT5 account.
  try {
    window.localStorage.removeItem("mt_password");
  } catch {
    /* ignore */
  }
  persist();
}

export function setSetting<K extends keyof AppSettings>(key: K, value: AppSettings[K]) {
  load();
  state = { ...state, settings: { ...state.settings, [key]: value } };
  persist();
}
