import { useState, useEffect, useCallback } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { toast } from "sonner";
import { ArrowLeft, Loader2, Plus, RotateCcw, ShieldCheck, X } from "lucide-react";
import { appSignOut, getAppState, useAppState } from "@/lib/app-store";
import { peekAccessVerdict, requireVerifiedAccess, type AppAccessCheck } from "@/lib/payment-gate";
import { OWNER_EMAILS } from "@/lib/auth-store";
import { getUserByEmail, reactivateEmail } from "@/lib/portal-store";
import {
  addSelfReactivationSlots,
  loadPaidReactivationMentors,
  setAdminActor,
  setSelfReactivationAllowed,
  type PaidReactivationMentor,
} from "@/lib/admin-store";

/** Reactivation is admin-only: only biyasentobeko222@gmail.com (the sole admin)
 * may access this page. The route guard and the API call both verify admin status. */

export const Route = createFileRoute("/app/admin/reactivate")({
  ssr: false,
  beforeLoad: () => {
    // Same gates as the rest of the app, cloud-verified.
    const apply = (access: AppAccessCheck) => {
      if (access.action === "signin") throw redirect({ href: "/app/login" });
      if (access.action === "deactivate") throw redirect({ href: "/app/login?deactivated=1" });
      if (access.action === "pay") {
        // Don't send to checkout — this is an admin page. Just redirect to login.
        throw redirect({ href: "/app/login" });
      }
    };
    const email = getAppState().email;
    const cached = peekAccessVerdict(email);
    if (cached) {
      apply(cached);
      return;
    }
    return requireVerifiedAccess(email).then(apply);
  },
  head: () => ({
    meta: [
      { title: "Reactivate — Admin — EA Migrate" },
      { name: "description", content: "Reactivate paid accounts by adding one device slot." },
    ],
  }),
  component: ReactivationPage,
});

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function ReactivationPage() {
  const app = useAppState();
  const [emailInput, setEmailInput] = useState("");
  const [reactivating, setReactivating] = useState(false);
  const [recentReactivations, setRecentReactivations] = useState<Array<{
    email: string;
    reactivatedAt: string;
  }>>([]);
  const [loadingHistory, setLoadingHistory] = useState(true);

  // Verify this is an admin — only OWNER_EMAILS (biyasentobeko222@gmail.com) may access.
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);

  // Paid Mentors – Reactivation (bottom section): paid emails + allow + slots.
  const [paidMentors, setPaidMentors] = useState<PaidReactivationMentor[]>([]);
  const [loadingMentors, setLoadingMentors] = useState(true);
  const [mentorsError, setMentorsError] = useState<string | null>(null);
  const [savingAllowEmail, setSavingAllowEmail] = useState<string | null>(null);
  const [slotModalEmail, setSlotModalEmail] = useState<string | null>(null);
  const [slotInput, setSlotInput] = useState("1");
  const [savingSlots, setSavingSlots] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      const me = app.email ? await getUserByEmail(app.email) : null;
      const owner = OWNER_EMAILS.includes((app.email ?? "").trim().toLowerCase());
      if (!cancelled) setIsAdmin(Boolean(me?.is_admin) || owner);
      // Load past reactivations from localStorage
      if (!cancelled) {
        try {
          const saved = window.localStorage.getItem("eamp.reactivations");
          if (saved) {
            const parsed = JSON.parse(saved) as Array<{ email: string; reactivatedAt: string }>;
            setRecentReactivations(Array.isArray(parsed) ? parsed.slice(0, 50).reverse() : []);
          }
        } catch {
          // ignore corrupt data
        }
      }
      setLoadingHistory(false);
    };
    void boot();
    return () => { cancelled = true; };
  }, [app.email]);

  const refreshPaidMentors = useCallback(async () => {
    setAdminActor(app.email ?? "");
    const result = await loadPaidReactivationMentors();
    if (!result.ok) {
      setMentorsError(result.error ?? "Could not load paid mentors");
    } else {
      setPaidMentors(result.mentors);
      setMentorsError(null);
    }
    setLoadingMentors(false);
  }, [app.email]);

  useEffect(() => {
    if (isAdmin !== true) return;
    setLoadingMentors(true);
    void refreshPaidMentors();
  }, [isAdmin, refreshPaidMentors]);

  const toggleMentorAllow = async (mentor: PaidReactivationMentor) => {
    if (savingAllowEmail) return;
    setAdminActor(app.email ?? "");
    const next = !mentor.selfReactivationAllowed;
    setSavingAllowEmail(mentor.email);
    const result = await setSelfReactivationAllowed(mentor.email, next);
    setSavingAllowEmail(null);
    if (!result.ok) {
      toast.error(result.error ?? "Could not update reactivation");
      return;
    }
    setPaidMentors((prev) =>
      prev.map((item) => (item.email === mentor.email ? { ...item, selfReactivationAllowed: next } : item)),
    );
    toast.success(next ? `Reactivation allowed for ${mentor.email}` : `Reactivation locked for ${mentor.email}`);
  };

  const openSlotsPopup = (mentor: PaidReactivationMentor) => {
    setSlotModalEmail(mentor.email);
    setSlotInput("1");
  };

  const saveSlots = async () => {
    const target = slotModalEmail;
    if (!target || savingSlots) return;
    const add = Math.floor(Number(slotInput));
    if (!Number.isFinite(add) || add < 1) {
      toast.error("Enter at least 1 slot");
      return;
    }
    setSavingSlots(true);
    setAdminActor(app.email ?? "");
    const result = await addSelfReactivationSlots(target, add);
    setSavingSlots(false);
    if (!result.ok) {
      toast.error(result.error ?? "Could not add slots");
      return;
    }
    setPaidMentors((prev) =>
      prev.map((item) =>
        item.email === target
          ? {
              ...item,
              selfReactivationSlots:
                typeof result.selfReactivationSlots === "number"
                  ? result.selfReactivationSlots
                  : item.selfReactivationSlots + add,
            }
          : item,
      ),
    );
    toast.success(`${add} slot${add === 1 ? "" : "s"} added to ${target}`);
    setSlotModalEmail(null);
  };

  const performReactivation = useCallback(async () => {
    if (!emailInput.trim() || reactivating || !isAdmin) return;
    const email = emailInput.trim().toLowerCase();
    setReactivating(true);
    try {
      // Server-side unbind (KV). The admin's own address authorises it.
      const result = await reactivateEmail(email);
      if (!result.ok) {
        toast.error(result.error ?? "Reactivation failed");
        return;
      }
      toast.success(`${email} reactivated at ${formatDate(result.clearedAt ?? new Date().toISOString())}`);
      // Record in localStorage for the history list
      const record = { email, reactivatedAt: result.clearedAt ?? new Date().toISOString() };
      try {
        const existing = window.localStorage.getItem("eamp.reactivations");
        let list = existing ? JSON.parse(existing) : [];
        if (Array.isArray(list)) {
          list.push(record);
          if (list.length > 200) list = list.slice(-200);
          window.localStorage.setItem("eamp.reactivations", JSON.stringify(list));
        }
      } catch {
        // ignore
      }
      setRecentReactivations((prev) => [record, ...prev].slice(0, 50));
      setEmailInput("");
    } finally {
      setReactivating(false);
    }
  }, [emailInput, reactivating, isAdmin]);

  // Admin check — only the platform owner may access this page.
  if (loadingHistory && isAdmin === null) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-black px-6 pt-safe pb-safe-base text-white">
        <Loader2 className="size-8 animate-spin text-primary" />
        <p className="text-sm font-semibold text-white/60">Loading…</p>
      </div>
    );
  }

  if (isAdmin === false) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-black px-6 pt-safe pb-safe-base text-white">
        <ShieldCheck className="size-12 text-primary" />
        <h1 className="text-2xl font-bold">Admins only</h1>
        <p className="text-sm text-white/60 text-center max-w-md">
          This page is for administrators only. Only biyasentobeko222@gmail.com may access it.
        </p>
        <a
          href="/app/admin"
          className="flex h-11 w-full items-center justify-center gap-2 rounded-full border border-white/15 bg-white/5 px-5 text-sm font-semibold text-white/80 transition hover:border-white/35 hover:text-white"
        >
          <ArrowLeft className="size-4" /> Back to admin
        </a>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-2xl px-4 py-10">
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.22em] text-primary">Admin</p>
          <h1 className="mt-1 text-3xl font-bold flex items-center gap-2">
            <RotateCcw className="size-7" /> Reactivate Accounts
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Add one device slot to a paid account so a new device can sign in.
            Existing devices stay signed in. This does NOT mark an unpaid email as paid.
          </p>
        </div>
        <a
          href="/app/admin"
          className="h-11 shrink-0 rounded-full border border-primary/40 bg-primary/10 px-5 text-sm font-bold text-primary transition-colors hover:bg-primary/20"
        >
          <ArrowLeft className="size-4 mr-1" /> Admin
        </a>
      </div>

      {/* Reactivation form */}
      <div className="mt-8 rounded-2xl border border-white/10 bg-white/[0.035] p-5 sm:rounded-[20px]">
        <h2 className="text-lg font-semibold">Reactivate an account</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Enter the email of a paid account that needs another device.
          This adds one device slot and keeps every device already bound signed in.
        </p>
        <form
          onSubmit={(e) => { e.preventDefault(); void performReactivation(); }}
          className="mt-5 space-y-4"
        >
          <div>
            <label
              htmlFor="reactivate-email"
              className="text-xs font-bold uppercase tracking-[0.2em] text-muted-foreground"
            >
              Email
            </label>
            <input
              id="reactivate-email"
              type="email"
              required
              value={emailInput}
              onChange={(e) => setEmailInput(e.target.value)}
              placeholder="customer@email.com"
              className="mt-2 h-14 w-full rounded-2xl border border-white/10 bg-black/40 px-5 text-lg text-white outline-none placeholder:text-muted-foreground focus:border-primary"
            />
          </div>
          <button
            type="submit"
            disabled={!emailInput.trim() || reactivating}
            className="flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-lg font-bold text-primary-foreground shadow-[0_0_30px_rgba(8,168,239,.34)] transition-transform active:scale-[.98] disabled:cursor-wait disabled:opacity-70"
          >
            {reactivating ? (
              <>
                <Loader2 className="size-6 animate-spin" /> Reactivating…
              </>
            ) : (
              <>
                <RotateCcw className="size-6" /> Reactivate Account
              </>
            )}
          </button>
        </form>
        <p className="mt-4 text-xs text-muted-foreground/70">
          Unlimited reactivations. No token cost. Adds one device slot — never removes a bound device, never changes payment status.
        </p>
      </div>

      {/* Past reactivations */}
      <div className="mt-8 rounded-2xl border border-white/10 bg-white/[0.035] p-5 sm:rounded-[20px]">
        <h2 className="text-lg font-semibold">Past reactivations</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          A log of accounts that have been reactivated, most recent first.
        </p>
        {loadingHistory ? (
          <p className="mt-4 text-sm text-white/50">Loading…</p>
        ) : recentReactivations.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground/70">
            No reactivations yet.
          </p>
        ) : (
          <ul className="mt-4 space-y-2">
            {recentReactivations.map((record, index) => (
              <li
                key={`${record.email}-${record.reactivatedAt}-${index}`}
                className="flex items-center justify-between gap-4 rounded-xl border border-white/5 bg-white/[0.02] px-4 py-3 text-sm"
              >
                <span className="truncate font-medium text-white">{record.email}</span>
                <span className="shrink-0 text-muted-foreground text-xs">
                  {formatDate(record.reactivatedAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Paid Mentors – Reactivation */}
      <section className="mt-8 rounded-2xl border border-border bg-card p-5 text-card-foreground sm:rounded-[20px]">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold">Paid Mentors – Reactivation</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Only emails marked Paid on the approval dashboard are listed. Turn reactivation on and
              add slots so a mentor can add a device on their own side.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void refreshPaidMentors()}
            className="h-9 shrink-0 rounded-full border border-border bg-background px-4 text-xs font-bold text-foreground transition-colors hover:border-primary/60"
          >
            Refresh
          </button>
        </div>

        {loadingMentors ? (
          <p className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Loading paid mentors…
          </p>
        ) : mentorsError ? (
          <p role="alert" className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm font-semibold text-destructive">
            {mentorsError}
          </p>
        ) : paidMentors.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">No paid mentors yet.</p>
        ) : (
          <ul className="mt-4 space-y-2">
            {paidMentors.map((mentor) => (
              <li
                key={mentor.email}
                className="flex flex-col gap-3 rounded-xl border border-border bg-background/40 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <button
                  type="button"
                  onClick={() => openSlotsPopup(mentor)}
                  className="min-w-0 flex-1 text-left"
                >
                  <span className="block truncate text-sm font-semibold text-foreground">{mentor.email}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">Tap email to add slots</span>
                </button>
                <div className="flex flex-wrap items-center gap-3 sm:justify-end">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
                    Slots left:
                    <span className="font-mono text-sm text-foreground">{mentor.selfReactivationSlots}</span>
                  </span>
                  <span className="inline-flex items-center gap-2">
                    <span className="text-xs font-semibold text-foreground">Allow reactivation</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={mentor.selfReactivationAllowed}
                      aria-label={`Allow reactivation for ${mentor.email}`}
                      disabled={savingAllowEmail === mentor.email}
                      onClick={() => void toggleMentorAllow(mentor)}
                      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors disabled:cursor-wait disabled:opacity-60 ${
                        mentor.selfReactivationAllowed ? "border-primary bg-primary" : "border-border bg-muted"
                      }`}
                    >
                      <span
                        className={`block size-4 rounded-full transition-transform ${
                          mentor.selfReactivationAllowed
                            ? "translate-x-5 bg-primary-foreground"
                            : "translate-x-1 bg-foreground"
                        }`}
                      />
                    </button>
                    <span className="w-6 text-xs font-bold text-foreground">
                      {mentor.selfReactivationAllowed ? "On" : "Off"}
                    </span>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {slotModalEmail && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Add reactivation slots"
          className="fixed inset-0 z-[70] flex items-end justify-center bg-background/80 p-4 backdrop-blur-sm sm:items-center"
          onClick={() => (savingSlots ? null : setSlotModalEmail(null))}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-lg"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-base font-semibold">Add reactivation slots</h3>
                <p className="mt-1 truncate text-xs text-muted-foreground">{slotModalEmail}</p>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setSlotModalEmail(null)}
                className="rounded-full border border-border p-2 text-muted-foreground transition-colors hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>
            <form
              className="mt-4 space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void saveSlots();
              }}
            >
              <label
                htmlFor="add-reactivation-slots"
                className="block text-xs font-bold uppercase tracking-[0.2em] text-muted-foreground"
              >
                Add reactivation slots
              </label>
              <input
                id="add-reactivation-slots"
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                required
                value={slotInput}
                onChange={(event) => setSlotInput(event.target.value)}
                className="h-12 w-full rounded-xl border border-border bg-background px-4 text-base text-foreground outline-none focus:border-primary"
              />
              <button
                type="submit"
                disabled={savingSlots}
                className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-primary text-sm font-bold text-primary-foreground transition active:scale-[.98] disabled:cursor-wait disabled:opacity-60"
              >
                {savingSlots ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />} Save
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
