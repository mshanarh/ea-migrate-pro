import { useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { KeyRound, LogIn, Mail, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { AuthShell, Field } from "@/components/AuthShell";
import { portalSignIn } from "@/lib/portal-cloud";

export const Route = createFileRoute("/signin")({
  head: () => ({
    meta: [
      { title: "Mentor Sign In — EA Migrate" },
      {
        name: "description",
        content:
          "Sign in to EA Migrate to manage your Expert Advisors, licences and hosted MT4/MT5 sessions.",
      },
      { property: "og:title", content: "Mentor Sign In — EA Migrate" },
      {
        property: "og:description",
        content: "Access your EA Migrate dashboard, licences and hosted terminals.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: SignIn,
});

const inputClass =
  "h-14 rounded-full border-border bg-card px-5 text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:ring-primary";

function SignIn() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetStep, setResetStep] = useState<"request" | "verify">("request");
  const [resetEmail, setResetEmail] = useState("");
  const [resetCode, setResetCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [resetError, setResetError] = useState("");
  const [resetNotice, setResetNotice] = useState("");
  const [resetBusy, setResetBusy] = useState(false);
  const navigate = useNavigate();

  const openReset = () => {
    setResetEmail(email);
    setResetStep("request");
    setResetCode("");
    setResetError("");
    setResetNotice("");
    setNewPassword("");
    setConfirmPassword("");
    setResetOpen(true);
  };

  const requestResetCode = async () => {
    if (resetBusy) return;
    const address = resetEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setResetError("Enter a valid email address.");
      return;
    }
    setResetError("");
    setResetBusy(true);
    try {
      const response = await fetch("/api/password-reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "request", email: address }),
        signal: AbortSignal.timeout(20_000),
      });
      const reply = (await response.json().catch(() => null)) as
        | { ok?: boolean; error?: string; message?: string }
        | null;
      if (!reply || reply.ok !== true) {
        setResetError(reply?.error ?? "Account service is temporarily unavailable — try again");
        return;
      }
      setResetNotice(reply.message ?? "We sent a six-digit code to your email.");
      setResetStep("verify");
      setResetCode("");
    } catch {
      setResetError("Account service is temporarily unavailable — try again");
    } finally {
      setResetBusy(false);
    }
  };

  const resetPasswordWithCode = async () => {
    if (resetBusy) return;
    const address = resetEmail.trim();
    if (!/^\d{6}$/.test(resetCode.trim())) {
      setResetError("Enter the six-digit code from your email.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setResetError("Passwords do not match.");
      return;
    }
    if (newPassword.length < 8) {
      setResetError("Your new password must be at least 8 characters.");
      return;
    }
    setResetError("");
    setResetBusy(true);
    try {
      const response = await fetch("/api/password-reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "reset",
          email: address,
          code: resetCode.trim(),
          password: newPassword,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const reply = (await response.json().catch(() => null)) as
        | { ok?: boolean; error?: string }
        | null;
      if (!reply || reply.ok !== true) {
        setResetError(reply?.error ?? "Account service is temporarily unavailable — try again");
        return;
      }
      setEmail(address);
      setPassword("");
      setResetOpen(false);
      toast.success("Password reset. Sign in with your new password.");
    } catch {
      setResetError("Account service is temporarily unavailable — try again");
    } finally {
      setResetBusy(false);
    }
  };

  return (
    <AuthShell active="signin">
      <form
        className="mt-8 space-y-6"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setError("");
          setBusy(true);
          // Marked welcome in a storage-safe way — blocked sessionStorage
          // (private mode) must never crash the sign-in itself.
          const markWelcome = () => {
            try {
              sessionStorage.setItem("eamp_pending_welcome", "1");
            } catch {
              /* storage blocked — the welcome banner just won't show */
            }
          };
          try {
            const cloud = await portalSignIn(email.trim(), password);
            if (cloud.enabled && cloud.ok && cloud.account) {
              // Seed this device with the KV account and sign in locally.
              const { adoptCloudPassword, ensureLocalAccount, hydrateFromCloud, setCurrentAccount } = await import("@/lib/auth-store");
              ensureLocalAccount(cloud.account);
              hydrateFromCloud([cloud.account]);
              adoptCloudPassword(email.trim(), password);
              setCurrentAccount(cloud.account.email || email.trim());
              markWelcome();
              // EVERYONE lands on the mentor portal — admins reach the
              // admin console from its sidebar link inside the portal.
              navigate({ to: "/dashboard" });
              return;
            }
            if (cloud.resetRequired) {
              setError(cloud.error ?? "Please reset your password");
              setResetEmail(email.trim());
              setResetStep("request");
              setResetCode("");
              setResetError("");
              setResetNotice("Please reset your password");
              setNewPassword("");
              setConfirmPassword("");
              setResetOpen(true);
              return;
            }
            setError(cloud.error ?? "Wrong email or password. Try again.");
          } catch (submitError) {
            console.error("[sign-in] unexpected failure:", submitError);
            setError("Account service is temporarily unavailable — try again");
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label="Email address">
          <Input
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="Enter your email address"
            className={inputClass}
          />
        </Field>

        <Field
          label="Password"
          right={
            <button
              type="button"
              onClick={openReset}
              className="text-xs font-semibold text-primary hover:underline"
            >
              Forgot password?
            </button>
          }
        >
          <Input
            type="password"
            required
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter your password"
            className={inputClass}
          />
        </Field>

        {error && <p className="text-center text-sm text-destructive">{error}</p>}

        <Button
          type="submit"
          size="lg"
          disabled={busy}
          className="h-14 w-full rounded-full bg-primary text-base font-bold text-primary-foreground uppercase shadow-lg"
        >
          {busy ? (
            <span className="flex items-center gap-3">
              <span className="size-5 animate-spin rounded-full border-2 border-primary-foreground/25 border-t-primary-foreground" />
              Signing in…
            </span>
          ) : (
            <>
              <LogIn className="size-5" /> Sign in
            </>
          )}
        </Button>

        <div className="flex justify-center gap-6 text-sm text-muted-foreground">
          <Link to="/" className="hover:text-primary">
            Back home
          </Link>
        </div>
      </form>

      <Dialog open={resetOpen} onOpenChange={setResetOpen}>
        <DialogContent className="rounded-3xl border-primary/20 bg-card p-6 text-foreground shadow-xl sm:max-w-md">
          <div className="flex items-start gap-3">
            <div className="flex size-11 items-center justify-center rounded-2xl bg-primary/10">
              <KeyRound className="size-5 text-primary" />
            </div>
            <div className="min-w-0 flex-1">
              <DialogTitle className="text-xl font-bold">Reset password</DialogTitle>
              <p className="mt-1 text-sm text-muted-foreground">
                {resetStep === "request"
                  ? "We'll email you a six-digit code to verify your account."
                  : "Enter the code from your email and choose a new password."}
              </p>
            </div>
            <button type="button" onClick={() => setResetOpen(false)} aria-label="Close" className="text-muted-foreground hover:text-foreground">
              <X className="size-5" />
            </button>
          </div>

          <form
            className="mt-6 space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (resetStep === "request") void requestResetCode();
              else void resetPasswordWithCode();
            }}
          >
            <Field label="Email address">
              <div className="flex h-14 items-center gap-3 rounded-full border border-border bg-card px-5">
                <Mail className="size-4 text-muted-foreground" />
                <input
                  type="email"
                  required
                  value={resetEmail}
                  onChange={(e) => setResetEmail(e.target.value)}
                  placeholder="you@example.com"
                  className="h-full min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground/60"
                />
              </div>
            </Field>

            {resetNotice && <p className="text-center text-sm text-primary">{resetNotice}</p>}

            {resetStep === "verify" && (
              <>
                <Field label="Six-digit code">
                  <Input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    required
                    maxLength={6}
                    value={resetCode}
                    onChange={(e) => setResetCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                    placeholder="000000"
                    className={`${inputClass} text-center tracking-[0.4em]`}
                  />
                </Field>
                <Field label="New password">
                  <Input
                    type="password"
                    required
                    minLength={8}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="At least 8 characters"
                    className={inputClass}
                  />
                </Field>
                <Field label="Confirm password">
                  <Input
                    type="password"
                    required
                    minLength={8}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repeat your new password"
                    className={inputClass}
                  />
                </Field>
              </>
            )}

            {resetError && <p className="text-center text-sm text-destructive">{resetError}</p>}

            <Button
              type="submit"
              disabled={resetBusy}
              className="h-14 w-full rounded-full bg-primary text-base font-bold text-primary-foreground uppercase shadow-lg"
            >
              {resetBusy
                ? resetStep === "request"
                  ? "Sending code…"
                  : "Saving password…"
                : resetStep === "request"
                  ? "Send six-digit code"
                  : "Reset password"}
            </Button>

            {resetStep === "verify" && (
              <button
                type="button"
                onClick={() => {
                  setResetStep("request");
                  setResetCode("");
                  setResetError("");
                  setResetNotice("");
                }}
                disabled={resetBusy}
                className="mx-auto block text-xs font-semibold text-primary hover:underline"
              >
                Use a different email
              </button>
            )}
          </form>
        </DialogContent>
      </Dialog>
    </AuthShell>
  );
}
