import { useCallback, useEffect, useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import {
  CalendarClock,
  Check,
  Coins,
  Copy,
  Loader2,
  Lock,
  Mail,
  PlusCircle,
  RefreshCcw,
  ShieldCheck,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useCurrentAccount } from "@/lib/auth-store";
import {
  getReactivationEnabled,
  getSelfReactivationStatus,
  reactivateEmail,
  selfReactivateEmail,
} from "@/lib/portal-store";
import { checkReactivationEmail } from "@/lib/reactivation-check";
import { describeError as formatReactivationFailure } from "@/lib/portal-paid";
import {
  loadPaidReactivationMentors,
  setAdminActor,
  setSelfReactivationAllowed,
  setSelfReactivationSlots,
  type PaidReactivationMentor,
} from "@/lib/admin-store";

export const Route = createFileRoute("/dashboard/reactivate")({
  ssr: false,
  component: ReactivateClientPage,
});

/*
 * TOKENS ARE PAID BY BANK TRANSFER — there is no checkout provider any more.
 * The mentor transfers to the same Standard Bank account as every other plan
 * and emails the proof; the owner adds the tokens once it is confirmed.
 */
const TOKEN_BANK = {
  bank: "Standard Bank",
  branch: "927",
  holder: "Ea migrate",
  account: "10 23 913 954 0",
  type: "CURRENT",
} as const;
/** The platform email that proof of payment goes to. */
const PAYMENT_PROOF_EMAIL = "eamigratepro@gmail.com";
const TOKEN_PRICE_ZAR = 100;
/** Admins never run out: their balance is pinned to 1,000,000 tokens. */
const ADMIN_TOKEN_BALANCE = 1_000_000;

const GUARANTEES = [
  {
    icon: ShieldCheck,
    title: "Paid clients only",
    body: "Unpaid emails are refused — reactivation works only for emails that have paid.",
  },
  {
    icon: Users,
    title: "Your clients only",
    body: "Only emails registered on the platform can be released; anything else is rejected.",
  },
  {
    icon: CalendarClock,
    title: "Dates protected",
    body: "Expiry dates, licence keys and the subscription are never touched.",
  },
];

function getStoredTokens(email: string): number {
  if (typeof window === "undefined") return 0;
  const key = `eamp.tokens.${email.toLowerCase()}`;
  const stored = window.localStorage.getItem(key);
  return stored !== null ? Number(stored) : 0;
}

function setStoredTokens(email: string, amount: number) {
  if (typeof window === "undefined") return;
  const key = `eamp.tokens.${email.toLowerCase()}`;
  window.localStorage.setItem(key, Math.max(0, amount).toString());
}

function ReactivateClientPage() {
  const account = useCurrentAccount();
  // Only the platform admin (biyasentobeko222@gmail.com) may reactivate any
  // email. Everyone else reactivates their own signed-in email only.
  const isAdmin = !!account && account.email.trim().toLowerCase() === "biyasentobeko222@gmail.com";
  const [cloudAllowed, setCloudAllowed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [clientEmail, setClientEmail] = useState("");
  const [error, setError] = useState("");
  // Which stores were asked and what each answered — shown with a refusal so a
  // missing registration is identifiable instead of guessed at.
  const [diagnostic, setDiagnostic] = useState("");
  const [busy, setBusy] = useState(false);

  // Token state
  const [tokens, setTokens] = useState(0);
  const [selectedTokens, setSelectedTokens] = useState<number>(1);

  useEffect(() => {
    if (!account) return;
    // ADMINS: pin the balance to 1,000,000 — reactivation is never
    // token-limited for the platform owner.
    if (isAdmin) {
      setStoredTokens(account.email, ADMIN_TOKEN_BALANCE);
      setTokens(ADMIN_TOKEN_BALANCE);
      return;
    }
    setTokens(getStoredTokens(account.email));
  }, [account, isAdmin]);

  // Mentors: load cloud lock
  useEffect(() => {
    if (!account || isAdmin) return;
    let cancelled = false;
    void getReactivationEnabled(account.email).then((allowed) => {
      if (!cancelled) setCloudAllowed(allowed);
    });
    return () => {
      cancelled = true;
    };
  }, [account, isAdmin]);

  // SELF-SERVICE REACTIVATION — the signed-in mentor's own account. Polls the
  // account store so the admin's Allow switch and new slots show up live.
  const [selfStatus, setSelfStatus] = useState<{ loading: boolean; allowed: boolean; slotsLeft: number }>({
    loading: true,
    allowed: false,
    slotsLeft: 0,
  });
  const [selfBusy, setSelfBusy] = useState(false);
  const [selfError, setSelfError] = useState("");

  // PAID MENTORS – REACTIVATION — bottom of the admin view only.
  const [paidMentors, setPaidMentors] = useState<PaidReactivationMentor[]>([]);
  const [loadingMentors, setLoadingMentors] = useState(true);
  const [mentorsError, setMentorsError] = useState<string | null>(null);
  const [savingAllowEmail, setSavingAllowEmail] = useState<string | null>(null);
  const [reactModalEmail, setReactModalEmail] = useState<string | null>(null);
  const [reactInput, setReactInput] = useState("1");
  const [savingReacts, setSavingReacts] = useState(false);

  const refreshPaidMentors = useCallback(async () => {
    setAdminActor(account?.email ?? "");
    const result = await loadPaidReactivationMentors();
    if (!result.ok) {
      setMentorsError(result.error ?? "Could not load paid mentors");
    } else {
      setPaidMentors(result.mentors);
      setMentorsError(null);
    }
    setLoadingMentors(false);
  }, [account?.email]);

  useEffect(() => {
    if (!isAdmin) return;
    setLoadingMentors(true);
    void refreshPaidMentors();
  }, [isAdmin, refreshPaidMentors]);

  const toggleMentorAllow = async (mentor: PaidReactivationMentor) => {
    if (savingAllowEmail) return;
    setAdminActor(account?.email ?? "");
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

  const openReactsPopup = (mentor: PaidReactivationMentor) => {
    setReactModalEmail(mentor.email);
    setReactInput(String(mentor.selfReactivationSlots));
  };

  const saveReacts = async () => {
    const target = reactModalEmail;
    if (!target || savingReacts) return;
    const count = Math.floor(Number(reactInput));
    if (!Number.isFinite(count) || count < 0) {
      toast.error("Enter a number of reactivations");
      return;
    }
    setSavingReacts(true);
    setAdminActor(account?.email ?? "");
    const result = await setSelfReactivationSlots(target, count);
    setSavingReacts(false);
    if (!result.ok) {
      toast.error(result.error ?? "Could not save reactivations");
      return;
    }
    setPaidMentors((prev) =>
      prev.map((item) =>
        item.email === target
          ? {
              ...item,
              selfReactivationSlots:
                typeof result.selfReactivationSlots === "number" ? result.selfReactivationSlots : count,
            }
          : item,
      ),
    );
    toast.success(`Reactivations set to ${count} for ${target}`);
    setReactModalEmail(null);
  };

  const refreshSelfStatus = useCallback(async (email: string) => {
    const status = await getSelfReactivationStatus(email);
    setSelfStatus({ loading: false, allowed: status.allowed, slotsLeft: status.slotsLeft });
  }, []);

  useEffect(() => {
    if (!account || isAdmin) return;
    let cancelled = false;
    const check = async () => {
      const status = await getSelfReactivationStatus(account.email);
      if (cancelled) return;
      setSelfStatus({ loading: false, allowed: status.allowed, slotsLeft: status.slotsLeft });
    };
    void check();
    const timer = window.setInterval(() => void check(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [account, isAdmin]);

  const handleSelfReactivate = async () => {
    if (!account || selfBusy) return;
    setSelfBusy(true);
    setSelfError("");
    const result = await selfReactivateEmail(account.email);
    setSelfBusy(false);
    if (!result.ok) {
      setSelfError(result.error ?? "Contact admin for reactivation.");
      await refreshSelfStatus(account.email);
      toast.error(result.error ?? "Contact admin for reactivation.");
      return;
    }
    setSelfStatus({ loading: false, allowed: true, slotsLeft: result.slotsLeft ?? 0 });
    await refreshSelfStatus(account.email);
    toast.success(`Reactivated. Reactivations left: ${result.slotsLeft ?? 0}`);
  };

  if (!account) return null;
  /**
   * THE MENTOR'S OWN REACTIVATE PAGE — no email field, own signed-in email only.
   * Allow OFF → locked card (Reactivate hidden). Allow ON with 0 reactivations
   * left → the Reactivate button is visible but locked. Allow ON with
   * reactivations left → unlocked.
   */
  if (!isAdmin) {
    const unlocked = selfStatus.allowed && selfStatus.slotsLeft > 0;
    return (
      <div className="mx-auto max-w-2xl">
        <p className="text-xs font-bold uppercase tracking-[0.22em] text-primary">Your account</p>
        <h1 className="mt-1 text-3xl font-bold">Reactivate</h1>
        <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
          Reactivate your account so you can sign in on a new device. Existing devices stay signed in
          — your licence, payment and robots stay exactly as they are.
        </p>

        <div className="panel mt-6 p-6">
          {selfStatus.loading ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Checking reactivation…
            </p>
          ) : !selfStatus.allowed ? (
            <div className="rounded-2xl border border-border bg-muted/40 p-4">
              <p className="flex items-center gap-2 text-sm font-bold text-foreground">
                <Lock className="size-4 text-primary" /> Reactivation is locked
              </p>
              <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                Contact admin for reactivation.
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm font-semibold text-foreground">
                  Reactivations left: <span className="font-mono text-base">{selfStatus.slotsLeft}</span>
                </p>
                {unlocked ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-3 py-1 text-[10px] font-black uppercase text-primary">
                    <ShieldCheck className="size-3" /> Unlocked
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-3 py-1 text-[10px] font-black uppercase text-muted-foreground">
                    <Lock className="size-3" /> Locked
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={!unlocked || selfBusy}
                onClick={() => void handleSelfReactivate()}
                className="mt-4 flex h-14 w-full items-center justify-center gap-2 rounded-full bg-primary text-base font-bold text-primary-foreground transition active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {selfBusy ? (
                  <Loader2 className="size-5 animate-spin" />
                ) : unlocked ? (
                  <RefreshCcw className="size-5" />
                ) : (
                  <Lock className="size-5" />
                )}
                {selfBusy ? "Reactivating…" : "Reactivate"}
              </button>
              {unlocked ? (
                <p className="mt-3 text-center text-xs text-muted-foreground">
                  Each successful reactivation uses 1. Existing devices stay signed in.
                </p>
              ) : (
                <p className="mt-3 text-center text-sm font-semibold text-muted-foreground">
                  Contact admin for reactivation.
                </p>
              )}
            </>
          )}
          {selfError && (
            <p
              role="alert"
              className="mt-3 rounded-2xl border border-destructive/40 bg-destructive/10 p-3 text-sm font-semibold text-destructive"
            >
              {selfError}
            </p>
          )}
        </div>
      </div>
    );
  }
  /**
   * ADMIN ONLY — biyasentobeko222@gmail.com may reactivate any email.
   */
  const allowed = isAdmin || cloudAllowed;

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/dashboard/reactivate`);
      setCopied(true);
      toast.success("Page link copied");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Copy failed — copy the URL from the address bar.");
    }
  };

  const handleBuyTokens = () => {
    const subject = encodeURIComponent("EA Migrate — reactivation tokens payment");
    const body = encodeURIComponent(
      `Hi EA Migrate,\n\n` +
        `I have paid for ${selectedTokens} reactivation token(s) ` +
        `(R${selectedTokens * TOKEN_PRICE_ZAR}). Proof of payment is attached.\n\n` +
        `My account email: ${account.email}\n` +
        `Tokens: ${selectedTokens}\n` +
        `Amount paid: R${selectedTokens * TOKEN_PRICE_ZAR}\n\n` +
        `Bank used: ${TOKEN_BANK.bank} · ${TOKEN_BANK.type} · ` +
        `acct ${TOKEN_BANK.account}\n\nThank you.`,
    );
    window.location.href = `mailto:${PAYMENT_PROOF_EMAIL}?subject=${subject}&body=${body}`;
  };

  const handleClaimTokens = (amountToAdd: number) => {
    const updated = tokens + amountToAdd;
    setStoredTokens(account.email, updated);
    setTokens(updated);
    toast.success(`Success! Added ${amountToAdd} token(s). Current balance: ${updated}`);
  };

  const handleReactivateClient = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const cleanEmail = clientEmail.trim().toLowerCase();
    if (!cleanEmail) return;

    // Check token balance (admins can bypass if balance is 0)
    if (tokens < 1 && !isAdmin) {
      setError("No reactivation tokens left. Each reactivation costs 1 token (R100). Please purchase tokens above.");
      return;
    }

    setBusy(true);
    setError("");
    setDiagnostic("");

    if (!isAdmin) {
      const stillAllowed = await getReactivationEnabled(account.email);
      if (!stillAllowed) {
        setBusy(false);
        setCloudAllowed(false);
        setError("Locked by your admin — reactivation is not enabled for your account.");
        return;
      }
    }

    // VALIDATE AGAINST THE SAME STORES THE LOGIN FLOW TRUSTS — the KV
    // registration store and the paid ledger, plus the users row, mentor
    // licence keys and portal accounts. A client the KV store knows is a real
    // client even when no Supabase `users` row exists yet.
    //
    // NO RAW NETWORK ERROR IS EVER SHOWN. Each store read is already isolated
    // (see reactivation-check); this guard covers anything that still escapes,
    // and the technical detail stays in the diagnostic block.
    let check: Awaited<ReturnType<typeof checkReactivationEmail>>;
    try {
      check = await checkReactivationEmail(cleanEmail);
    } catch (error) {
      setBusy(false);
      setError("Re-activation check could not complete — one record source was unreachable. Please try again.");
      setDiagnostic(`[reactivation] ${cleanEmail} — check failed: ${formatReactivationFailure(error)}`);
      return;
    }
    console.info(check.diagnostic);
    if (!check.registered || !check.paid) {
      setBusy(false);
      setError(
        check.error ??
          "Not reactivated — this email is registered but not marked paid. Ask the platform admin to mark it paid, then try again.",
      );
      setDiagnostic(check.diagnostic);
      return;
    }

    // ADD ONE DEVICE SLOT — through /api/account, server-side, KV only.
    // The browser never writes the store: the endpoint adds 1 allowed device
    // slot and keeps every device that is already bound (the old phone stays
    // signed in). Payment, paidAt, licence keys, expiry and the subscription
    // are untouched. The token is charged below, only after the server has
    // confirmed the slot was added.
    let unbindError: string | null = null;
    let clearedAt: string | undefined;
    try {
      const result = await reactivateEmail(cleanEmail);
      if (!result.ok) unbindError = result.error ?? "The device binding could not be cleared.";
      clearedAt = result.clearedAt;
    } catch (error) {
      unbindError = "The device binding could not be cleared — one record source was unreachable. Please try again.";
      setDiagnostic(`${check.diagnostic} | device unbind threw: ${formatReactivationFailure(error)}`);
    }

    setBusy(false);
    if (unbindError) {
      setError(unbindError);
      setDiagnostic(`${check.diagnostic} | device unbind failed (no token charged): ${unbindError}`);
      return;
    }

    // TOKEN CHARGED ONLY NOW — after the server confirmed the new slot.
    if (tokens > 0) {
      const updated = tokens - 1;
      setStoredTokens(account.email, updated);
      setTokens(updated);
    }
    console.info(
      `[reactivate] ${cleanEmail} released at ${clearedAt ?? new Date().toISOString()} — 1 token charged`,
    );

    setClientEmail("");
    toast.success(`${cleanEmail} reactivated — 1 device slot added. 1 token deducted. Remaining tokens: ${Math.max(0, tokens - 1)}`);
  };

  return (
    <div className="mx-auto max-w-3xl">
      <p className="text-xs font-bold uppercase tracking-[0.22em] text-primary">Client access</p>
      <h1 className="mt-1 text-3xl font-bold">Re-activate Client</h1>
      <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
        Add a device slot for a paid client so they can sign in on a new device — their old device stays signed in, and keys, dates and subscriptions stay exactly as they are.
      </p>

      {/* TOKEN BALANCE & TOP UP CARD */}
      <div className="mt-6 rounded-3xl border border-primary/30 bg-primary/[0.04] p-6 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-primary/20 text-primary">
              <Coins className="size-6" />
            </span>
            <div>
              <p className="text-xs font-bold uppercase tracking-[0.18em] text-primary">Reactivation Tokens</p>
              <h3 className="text-2xl font-black">{tokens} Token{tokens === 1 ? "" : "s"} Available</h3>
            </div>
          </div>
          <div className="text-right">
            <span className="inline-block rounded-full bg-white/10 px-3 py-1 text-xs font-bold text-white/90">
              R{TOKEN_PRICE_ZAR} per token
            </span>
            <p className="mt-1 text-[11px] text-muted-foreground">1 Token = 1 Client Reactivation</p>
          </div>
        </div>

        {/* PACKAGE SELECTOR & PURCHASE BUTTONS */}
        <div className="mt-5 border-t border-white/10 pt-4">
          <p className="text-xs font-semibold text-muted-foreground">Select Quantity:</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {[1, 2, 5, 10].map((qty) => (
              <button
                key={qty}
                type="button"
                onClick={() => setSelectedTokens(qty)}
                className={`rounded-xl border px-3.5 py-1.5 text-xs font-bold transition ${
                  selectedTokens === qty
                    ? "border-primary bg-primary text-black"
                    : "border-white/10 bg-white/5 text-white/80 hover:bg-white/10"
                }`}
              >
                {qty} {qty === 1 ? "Token" : "Tokens"} (R{qty * TOKEN_PRICE_ZAR})
              </button>
            ))}
          </div>

          <div className="mt-4 rounded-2xl border border-white/10 bg-black/30 p-4">
            <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-primary">
              🏦 Pay by bank transfer
            </p>
            <dl className="mt-2 grid gap-1 text-xs text-muted-foreground">
              <div className="flex justify-between gap-3">
                <dt>Bank / type</dt>
                <dd className="font-mono font-semibold text-white">
                  {TOKEN_BANK.bank} · {TOKEN_BANK.type}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt>Branch code</dt>
                <dd className="font-mono font-semibold text-white">{TOKEN_BANK.branch}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt>Account holder</dt>
                <dd className="font-mono font-semibold text-white">{TOKEN_BANK.holder}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt>Account number</dt>
                <dd className="font-mono font-semibold text-white select-all">{TOKEN_BANK.account}</dd>
              </div>
            </dl>
            <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
              Transfer R{selectedTokens * TOKEN_PRICE_ZAR}, then email the proof to{" "}
              <a href={`mailto:${PAYMENT_PROOF_EMAIL}`} className="font-semibold text-primary underline">
                {PAYMENT_PROOF_EMAIL}
              </a>{" "}
              — tokens are added to your balance once it is confirmed.
            </p>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button
              type="button"
              onClick={handleBuyTokens}
              className="gap-2 rounded-xl bg-primary font-bold text-black hover:bg-primary/90"
            >
              <Mail className="size-4" /> Email proof for {selectedTokens} token
              {selectedTokens === 1 ? "" : "s"} · R{selectedTokens * TOKEN_PRICE_ZAR}
            </Button>
            {isAdmin && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => handleClaimTokens(ADMIN_TOKEN_BALANCE)}
                className="gap-1 text-xs text-amber-300"
              >
                <PlusCircle className="size-3.5" /> Admin — refill to 1,000,000
              </Button>
            )}
          </div>
        </div>
      </div>

      <div className="panel mt-6 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-primary/15 text-primary">
              <RefreshCcw className="size-6" />
            </span>
            <div className="min-w-0">
              <p className="text-xs font-bold uppercase tracking-[0.22em] text-primary">Client access</p>
              <h2 className="text-xl font-bold">Re-activate Client</h2>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {allowed ? (
              <span className="flex items-center gap-1 rounded-full border border-emerald-400/40 bg-emerald-400/10 px-3 py-1 text-[10px] font-black uppercase text-emerald-300">
                <ShieldCheck className="size-3" /> Unlocked{isAdmin ? " · Admin" : ""}
              </span>
            ) : (
              <span className="flex items-center gap-1 rounded-full border border-amber-400/40 bg-amber-400/10 px-3 py-1 text-[10px] font-black uppercase text-amber-300">
                <Lock className="size-3" /> Locked
              </span>
            )}
            <Button type="button" size="sm" variant="secondary" className="rounded-full" onClick={() => void copyLink()}>
              {copied ? <Check className="size-4" /> : <Copy className="size-4" />} Copy link
            </Button>
          </div>
        </div>

        <div className="mt-5 grid gap-3 sm:grid-cols-3">
          {GUARANTEES.map(({ icon: Icon, title, body }) => (
            <div key={title} className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
              <span className="flex size-10 items-center justify-center rounded-xl bg-primary/15 text-primary">
                <Icon className="size-5" />
              </span>
              <p className="mt-3 text-sm font-bold">{title}</p>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{body}</p>
            </div>
          ))}
        </div>

        <div className="mt-5 rounded-2xl border border-primary/25 bg-primary/5 p-4">
          <p className="flex items-center gap-2 text-sm font-bold text-primary">
            <CalendarClock className="size-4" /> Expiry dates are protected
          </p>
          <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
            Re-activating adds one allowed device slot. No device is removed — the old phone stays signed in and the new device
            can bind too. The client keeps their licence key, their EA and the exact time left on their subscription.
          </p>
        </div>

        {allowed ? (
          <form className="mt-5 space-y-3" onSubmit={(event) => void handleReactivateClient(event)}>
            <label className="block">
              <span className="text-xs font-bold uppercase tracking-[0.14em] text-muted-foreground">Client email</span>
              <input
                type="email"
                required
                value={clientEmail}
                onChange={(event) => {
                  setClientEmail(event.target.value);
                  setError("");
                  setDiagnostic("");
                }}
                placeholder="user@example.com"
                className="mt-2 h-14 w-full rounded-2xl border border-white/10 bg-white/[0.04] px-5 text-base outline-none placeholder:text-white/30 focus:border-primary/60"
              />
            </label>
            {error && (
              <p role="alert" className="rounded-2xl border border-red-400/40 bg-red-400/10 p-3 text-sm font-semibold text-red-300">
                {error}
              </p>
            )}
            {/* WHICH STORES WERE CHECKED — the answer to "why was my client
                refused", readable and copyable instead of a guess. */}
            {diagnostic && (
              <p
                data-testid="reactivation-diagnostic"
                className="rounded-2xl border border-white/10 bg-white/[0.03] p-3 font-mono text-[10px] leading-relaxed break-words text-white/55"
              >
                {diagnostic}
              </p>
            )}
            <Button type="submit" size="lg" disabled={busy} className="h-14 w-full rounded-full text-base font-bold">
              <RefreshCcw className="size-4" /> {busy ? "Reactivating…" : "Re-activate (Cost: 1 Token)"}
            </Button>
            <p className="text-center text-xs text-muted-foreground">
              Paid clients only · costs 1 token · adds 1 device slot and keeps existing devices signed in.
            </p>
          </form>
        ) : (
          <div className="mt-5 rounded-2xl border border-amber-400/30 bg-amber-400/[0.07] p-4">
            <p className="flex items-center gap-2 text-sm font-bold text-amber-300">
              <Lock className="size-4" /> Locked by your admin
            </p>
            <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
              Ask your admin to unlock reactivation for your account. Once unlocked, you can release a paid client's device here.
            </p>
          </div>
        )}
      </div>

      {/* Paid Mentors – Reactivation — only biyasentobeko222@gmail.com sees this. */}
      <section className="mt-8 rounded-2xl border border-border bg-card p-5 text-card-foreground sm:rounded-[20px]">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold">Paid Mentors – Reactivation</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Only emails marked Paid on the approval dashboard are listed. Turn reactivation on and
              set how many times a mentor can reactivate on their own side.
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
                  onClick={() => openReactsPopup(mentor)}
                  className="min-w-0 flex-1 text-left"
                >
                  <span className="block truncate text-sm font-semibold text-foreground">{mentor.email}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">Tap email to set reactivations</span>
                </button>
                <div className="flex flex-wrap items-center gap-3 sm:justify-end">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
                    Reactivations:
                    <span className="font-mono text-sm text-foreground">{mentor.selfReactivationSlots}</span>
                  </span>
                  <span className="inline-flex items-center gap-2">
                    <span className="text-xs font-semibold text-foreground">Allow</span>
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

      {reactModalEmail && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Set reactivations"
          className="fixed inset-0 z-[70] flex items-end justify-center bg-background/80 p-4 backdrop-blur-sm sm:items-center"
          onClick={() => (savingReacts ? null : setReactModalEmail(null))}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-lg"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-base font-semibold">Reactivations</h3>
                <p className="mt-1 truncate text-xs text-muted-foreground">{reactModalEmail}</p>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setReactModalEmail(null)}
                className="rounded-full border border-border p-2 text-muted-foreground transition-colors hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>
            <form
              className="mt-4 space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void saveReacts();
              }}
            >
              <label
                htmlFor="set-reactivations"
                className="block text-xs font-bold uppercase tracking-[0.2em] text-muted-foreground"
              >
                Reactivations
              </label>
              <input
                id="set-reactivations"
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                required
                value={reactInput}
                onChange={(event) => setReactInput(event.target.value)}
                className="h-12 w-full rounded-xl border border-border bg-background px-4 text-base text-foreground outline-none focus:border-primary"
              />
              <button
                type="submit"
                disabled={savingReacts}
                className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-primary text-sm font-bold text-primary-foreground transition active:scale-[.98] disabled:cursor-wait disabled:opacity-60"
              >
                {savingReacts ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />} Save
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
