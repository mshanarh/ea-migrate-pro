import { Link } from "@tanstack/react-router";
import { BrandLogo } from "@/components/BrandLogo";
import { useSiteTheme } from "@/lib/site-theme";

/**
 * THE AUTH SHELL — mentor sign in / register.
 *
 * Deep navy + electric blue, published by the shared public-site theme
 * (html.site-theme, see lib/site-theme.ts). Every colour below is a token
 * utility — bg-background, bg-card, text-primary, border-border, hero-glow,
 * site-halo — so the forms, the tabs and the reset dialog all paint from the
 * same palette as the landing page. No hardcoded hex lives here.
 *
 * The logo is the dynamic BrandLogo: a logo uploaded in Settings → App logo
 * shows here automatically, with the built-in mascot as the only fallback.
 */

export function AuthShell({
  active,
  children,
}: {
  active: "signin" | "signup";
  children: React.ReactNode;
}) {
  useSiteTheme();

  const tab = (to: "/signin" | "/signup", label: string, key: "signin" | "signup") => (
    <Link
      to={to}
      className={`flex h-12 flex-1 items-center justify-center rounded-full text-sm font-bold tracking-wide uppercase transition-colors ${
        active === key
          ? "bg-primary font-black text-primary-foreground shadow-[var(--glow-soft)]"
          : "text-primary/70 hover:text-primary"
      }`}
    >
      {label}
    </Link>
  );

  return (
    <div className="relative min-h-screen overflow-hidden bg-background text-foreground">
      {/* Navy ambience — electric-blue light bleeding down from the top and a
          soft halo behind the card, no flat grey wash. */}
      <div
        aria-hidden
        className="hero-glow pointer-events-none absolute inset-x-0 -top-40 h-[420px]"
      />
      <div
        aria-hidden
        className="site-halo pointer-events-none absolute top-1/3 left-1/2 h-[320px] w-[320px] -translate-x-1/2 rounded-full blur-2xl"
      />

      <main className="relative mx-auto w-full max-w-md px-5 pt-12 pb-16">
        <div className="flex flex-col items-center text-center">
          <Link
            to="/"
            className="flex size-20 items-center justify-center rounded-full border border-primary/30 bg-card/70 p-2 shadow-[var(--glow-soft)] transition-transform duration-300 hover:scale-105"
          >
            <BrandLogo alt="EA Migrate" className="size-full object-contain" />
          </Link>
          <h1 className="mt-6 text-4xl font-bold tracking-tight text-foreground">
            EA <span className="text-primary">Migrate</span>
          </h1>
          <p className="mt-2 text-xs font-semibold tracking-[0.28em] text-primary uppercase">
            Premium MQL bot management
          </p>
        </div>

        <div className="mt-8 flex gap-1 rounded-full border border-border bg-card p-1.5">
          {tab("/signin", "Sign in", "signin")}
          {tab("/signup", "Register", "signup")}
        </div>

        {children}
      </main>
    </div>
  );
}

export function Field({
  label,
  children,
  right,
}: {
  label: string;
  children: React.ReactNode;
  right?: React.ReactNode;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-bold tracking-[0.16em] text-primary uppercase">{label}</span>
        {right}
      </div>
      {children}
    </div>
  );
}
