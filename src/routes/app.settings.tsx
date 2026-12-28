import { useRef, useState, type ReactNode } from "react";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowRight, Check, ChevronRight, ImagePlus, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { BackAnimationSection } from "@/components/app/BackAnimationSection";
import { FixedBottomNav } from "@/components/app/FixedBottomNav";
import { DraggableBotPopup } from "@/components/app/DraggableBotPopup";
import { MusicSettingsSection } from "@/components/app/MusicSettings";
import { BridgeSettingsSection } from "@/components/app/BridgeSettings";
import { StrategySettingsSection } from "@/components/app/StrategySettingsSection";
import { BrandLogo } from "@/components/BrandLogo";
import { NeonVicePreview } from "@/components/app/SignatureLayouts";
import { BottomNavStyles } from "@/components/app/BottomNavStyles";
import { usePlatform } from "@/lib/platform";
import { getAppState, leaveForCheckout } from "@/lib/app-store";
import { peekAccessVerdict, requireVerifiedAccess, type AppAccessCheck } from "@/lib/payment-gate";
import { clearCustomLogo, setCustomLogo, useBrand } from "@/lib/brand-store";
import { saveImageBlob } from "@/lib/media-store";
import {
  ACCENT_COLORS,
  APPEARANCE_CHOICES,
  FONT_OPTIONS,
  INTERFACE_THEMES,
  WALLPAPER_THUMBNAIL,
  accentColorValue,
  fontStack,
  setAccentColor,
  setAppearanceChoice,
  setFontOption,
  setInterfaceTheme,
  useCustomization,
} from "@/lib/app-customization";

export const Route = createFileRoute("/app/settings")({
  ssr: false,
  beforeLoad: () => {
    // Cloud-verified gates: no email → app login; a local "paid" record the
    // database does not confirm → Whop checkout.
    //
    // PAINT FIRST — the cached verdict renders synchronously and the cloud is
    // re-asked behind the screen (see peekAccessVerdict).
    const apply = (access: AppAccessCheck) => {
      if (access.action === "signin") throw redirect({ href: "/app/login" });
      // Access revoked by the owner (Set unpaid) — the gate signed the session
      // out; hand them the first page with the notice.
      if (access.action === "deactivate") throw redirect({ href: "/app/login?deactivated=1" });
      if (access.action === "pay") {
        leaveForCheckout();
        throw redirect({ href: "/app/login?pay=1" });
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
      { title: "Settings — EA Migrate" },
      {
        name: "description",
        content: "Customize colors, interface style, fonts, background effects and music.",
      },
    ],
  }),
  component: AppSettings,
});

/** The interface accent as a live CSS token (theme + colour cycle driven). */
const ACCENT_TOKEN = "var(--accent)";

/** Pill section header — tap the pill (or the >) to expand, like the screenshots. */
function PillSection({
  icon,
  label,
  open,
  onToggle,
  children,
  switchOn,
  onSwitch,
}: {
  icon: string;
  label: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
  switchOn?: boolean;
  onSwitch?: () => void;
}) {
  const isIos = usePlatform() === "ios";
  return (
    <section className="w-full max-w-full">
      <div
        className="if-card if-control flex items-center justify-between gap-3 border px-5 py-3.5"
        style={{ borderRadius: isIos ? "var(--plat-radius-control)" : "9999px" }}
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-3 text-left"
        >
          <span className="text-xl" aria-hidden>
            {icon}
          </span>
          <span className="if-header if-text truncate text-sm font-black tracking-wide">{label}</span>
        </button>
        {onSwitch && (
          <button
            type="button"
            role="switch"
            aria-checked={switchOn ?? false}
            aria-label={`Toggle ${label}`}
            onClick={onSwitch}
            className="relative h-7 w-12 shrink-0 rounded-full transition-colors"
            style={{ backgroundColor: switchOn ? ACCENT_TOKEN : "rgba(255,255,255,0.15)" }}
          >
            <span
              className="absolute top-1 size-5 rounded-full bg-white shadow transition-all"
              style={{ left: switchOn ? "26px" : "4px" }}
            />
          </button>
        )}
        <motion.button
          type="button"
          onClick={onToggle}
          aria-label={open ? `Collapse ${label}` : `Expand ${label}`}
          animate={{ rotate: open ? 90 : 0 }}
          transition={{ duration: 0.2, ease: "easeOut" }}
          className="flex size-7 shrink-0 items-center justify-center rounded-full bg-white/5 text-white/70"
        >
          <ChevronRight className="size-4" strokeWidth={2.6} />
        </motion.button>
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="content"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <div className="pt-4 pb-2">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

/**
 * APPEARANCE / THEME MODE — OBSIDIAN ONLY.
 *
 * The card paints the mode it actually applies (deep black glass, pure white
 * ink, accent glow). Light surfaces are retired: they put white plates behind
 * white text and dark ink on dark glass, so there is no second option to pick
 * and nothing on any screen can wash out. The mode stays persisted, so the
 * section still reports what the device is running.
 */
function AppearanceSection({ accent }: { accent: string }) {
  const { appearanceMode, background } = useCustomization();
  return (
    <div className="space-y-3">
      {APPEARANCE_CHOICES.map((option) => {
        const active = appearanceMode === option.mode && background === option.background;
        const dark = option.mode === "black";
        const wallpaper = option.background === "gta6";
        return (
          <button
            key={`${option.mode}-${option.background}`}
            type="button"
            onClick={() => setAppearanceChoice(option.mode, option.background)}
            aria-pressed={active}
            className="if-control relative rounded-2xl border p-2.5 text-left transition-transform active:scale-[0.98]"
            style={{
              borderColor: active ? accent : "rgba(255,255,255,0.12)",
              borderWidth: active ? 2 : 1,
              boxShadow: active ? `0 0 22px ${accent}55` : undefined,
            }}
          >
            {wallpaper ? (
              /* THE WALLPAPER PREVIEW — the real photo as a small thumbnail,
                 scrimmed with the same theme tokens the full-screen layer
                 uses, so the card reads exactly like the chosen canvas. */
              <span
                className="relative flex h-[92px] flex-col justify-between overflow-hidden rounded-xl border p-2.5"
                style={{ borderColor: "var(--if-border)", backgroundColor: "var(--if-surface)" }}
              >
                <img
                  src={WALLPAPER_THUMBNAIL}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  className="absolute inset-0 size-full object-cover object-center"
                />
                <span
                  aria-hidden
                  className="absolute inset-0"
                  style={{
                    background:
                      "linear-gradient(180deg, color-mix(in srgb, var(--if-bg) 30%, transparent), color-mix(in srgb, var(--if-bg) 82%, transparent))",
                  }}
                />
                <span
                  className="relative flex items-center gap-1.5"
                  style={{ color: "var(--if-text)" }}
                >
                  <span
                    className="size-3.5 rounded-full"
                    style={{ backgroundColor: accent }}
                    aria-hidden
                  />
                  <span className="text-[11px] font-black tracking-tight">{option.title}</span>
                </span>
                <span className="relative flex items-center gap-1" aria-hidden>
                  <span
                    className="h-1.5 flex-1 rounded-full"
                    style={{
                      backgroundColor: "color-mix(in srgb, var(--if-text) 30%, transparent)",
                    }}
                  />
                  <span
                    className="h-1.5 w-6 rounded-full"
                    style={{
                      backgroundColor: "color-mix(in srgb, var(--if-text) 55%, transparent)",
                    }}
                  />
                </span>
              </span>
            ) : (
              /* THE PREVIEW IS THE MODE ITSELF: surface, border and text. */
              <span
                className="flex h-[68px] flex-col justify-between rounded-xl border p-2.5"
                style={
                  dark
                    ? {
                        backgroundColor: "#0A0A0A",
                        borderColor: "rgba(255,255,255,0.16)",
                        color: "#FFFFFF",
                      }
                    : {
                        backgroundColor: "#FFFFFF",
                        borderColor: "rgba(0,0,0,0.10)",
                        color: "#0A0A0A",
                      }
                }
              >
                <span className="flex items-center gap-1.5">
                  <span
                    className="size-3.5 rounded-full"
                    style={{ backgroundColor: accent }}
                    aria-hidden
                  />
                  <span className="text-[11px] font-black tracking-tight">
                    {dark ? "Black / Dark" : "White / Light"}
                  </span>
                </span>
                <span className="flex items-center gap-1" aria-hidden>
                  <span
                    className="h-1.5 flex-1 rounded-full"
                    style={{ backgroundColor: dark ? "rgba(255,255,255,0.24)" : "rgba(0,0,0,0.12)" }}
                  />
                  <span
                    className="h-1.5 w-6 rounded-full"
                    style={{ backgroundColor: dark ? "rgba(255,255,255,0.5)" : "rgba(0,0,0,0.28)" }}
                  />
                </span>
              </span>
            )}

            <span className="if-muted mt-2 block text-[10px] font-semibold leading-snug">
              {option.body}
            </span>

            {active && (
              <span
                className="absolute right-2 top-2 flex size-5 items-center justify-center rounded-full"
                style={{ backgroundColor: accent, boxShadow: `0 0 12px ${accent}88` }}
              >
                <Check className="size-3.5 text-black" strokeWidth={3.5} />
              </span>
            )}
          </button>
        );
      })}
      <p className="if-muted px-1 text-[11px] font-semibold leading-snug">
        Black, White or the wallpaper changes only the app background; your selected interface stays
        unchanged.
      </p>
    </div>
  );
}

function AccentSection({ accent }: { accent: string }) {
  const { color } = useCustomization();
  return (
    <div className="grid grid-cols-3 gap-3">
      {ACCENT_COLORS.map((option) => (
        <button
          key={option.id}
          type="button"
          onClick={() => setAccentColor(option.id)}
          className={`if-control flex flex-col items-center gap-2 rounded-2xl border p-3 transition-transform active:scale-95 ${
            color === option.id ? "border-white/40 bg-white/10" : "border-white/10 bg-white/[0.03]"
          }`}
        >
          <span
            className="relative flex size-10 items-center justify-center rounded-full border border-white/20"
            style={{ backgroundColor: option.value, boxShadow: `0 0 18px ${option.value}80` }}
          >
            {color === option.id && <Check className="size-5 text-black" strokeWidth={3} />}
          </span>
          <span className="if-muted text-center text-[10px] font-bold">{option.name}</span>
        </button>
      ))}
      <span className="sr-only" style={{ color: accent }}>
        accent
      </span>
    </div>
  );
}

function InterfaceSection({ accent }: { accent: string }) {
  const { theme } = useCustomization();
  return (
    <div className="space-y-3">
      {INTERFACE_THEMES.map((option) => (
        <button
          key={option.id}
          type="button"
          onClick={() => setInterfaceTheme(option.id)}
          className="if-control flex w-full items-center justify-between gap-3 rounded-2xl border p-4 text-left transition-transform active:scale-[0.98]"
          style={{
            borderColor: theme === option.id ? accent : undefined,
            backgroundColor: theme === option.id ? `${accent}14` : undefined,
            boxShadow: theme === option.id ? `0 0 22px ${accent}33` : undefined,
          }}
        >
          <span className="min-w-0 flex-1">
            {option.id === "NEON VICE" && <NeonVicePreview />}
            <span className="if-text block text-sm font-black tracking-wide">{option.name}</span>
            <span className="if-muted block text-xs">{option.description}</span>
          </span>
          {theme === option.id && (
            <Check className="size-5 shrink-0" style={{ color: accent }} strokeWidth={3} />
          )}
        </button>
      ))}
    </div>
  );
}

function FontSection({ accent }: { accent: string }) {
  const { font } = useCustomization();
  return (
    <div className="space-y-3">
      {FONT_OPTIONS.map((option) => (
        <button
          key={option.id}
          type="button"
          onClick={() => setFontOption(option.id)}
          className="flex w-full items-center gap-4 rounded-2xl border p-4 text-left"
          style={{
            borderColor: font === option.id ? accent : "rgba(255,255,255,0.1)",
            borderWidth: font === option.id ? 2 : 1,
            backgroundColor: font === option.id ? `${accent}14` : "rgba(255,255,255,0.03)",
          }}
        >
          <span className="min-w-0 flex-1">
            <span
              className="block truncate text-2xl font-bold text-white"
              /* The picker's ONE intentional exception to the app font: each
                 option is drawn in its own face so the choice is visible. */
              data-font-sample
              style={{ "--font-sample": fontStack(option.id) } as React.CSSProperties}
            >
              {option.name}
            </span>
            <span className="mt-0.5 flex items-center gap-2">
              <span className="text-xs text-white/45">{option.description}</span>
              {"pro" in option && option.pro ? (
                <span
                  className="rounded-full border px-1.5 py-px text-[9px] font-black tracking-wider"
                  style={{ color: accent, borderColor: `${accent}66` }}
                >
                  PRO
                </span>
              ) : null}
            </span>
          </span>
          {font === option.id && (
            <span
              className="flex size-8 shrink-0 items-center justify-center rounded-full"
              style={{ backgroundColor: accent }}
            >
              <Check className="size-4 text-black" strokeWidth={3.5} />
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

function AppSettings() {
  const { color } = useCustomization();
  const accent = accentColorValue(color);
  const isIos = usePlatform() === "ios";

  const [openSections, setOpenSections] = useState<Record<string, boolean>>({});
  const toggleSection = (key: string) =>
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));

  return (
    <div className="app-fullscreen if-screen bg-black text-white">
      <div className="app-scroll-area">
        <main className="mx-auto flex min-h-full w-full max-w-md flex-col px-5 pt-safe pb-safe-nav">
          <div className="pb-5">
            <h1 className="if-header if-header-rule if-text text-3xl font-black tracking-tight">Settings</h1>
            <p className="if-muted mt-2 text-sm">
              Tap any section to open it. Changes apply instantly and are saved on this device.
            </p>
          </div>

          <div className="w-full max-w-full space-y-4">
            <PillSection
              icon="🎨"
              label="Accent Colors"
              open={!!openSections["accent"]}
              onToggle={() => toggleSection("accent")}
            >
              <AccentSection accent={accent} />
            </PillSection>

            <PillSection
              icon="🌓"
              label="Theme Mode"
              open={!!openSections["appearance"]}
              onToggle={() => toggleSection("appearance")}
            >
              <AppearanceSection accent={accent} />
            </PillSection>

            <PillSection
              icon="🖼️"
              label="Interface Styles"
              open={!!openSections["interface"]}
              onToggle={() => toggleSection("interface")}
            >
              <InterfaceSection accent={accent} />
            </PillSection>

            <PillSection
              icon="🔤"
              label="Font Styles"
              open={!!openSections["font"]}
              onToggle={() => toggleSection("font")}
            >
              <FontSection accent={accent} />
            </PillSection>

            <PillSection
              icon="🎞️"
              label="Back Animation"
              open={!!openSections["bg"]}
              onToggle={() => toggleSection("bg")}
            >
              <BackAnimationSection />
            </PillSection>

            <PillSection
              icon="🎵"
              label="Music"
              open={!!openSections["music"]}
              onToggle={() => toggleSection("music")}
            >
              <MusicSettingsSection accent={accent} />
            </PillSection>

            <PillSection
              icon="📰"
              label="Fundamentals — Economic Calendar"
              open={!!openSections["news"]}
              onToggle={() => toggleSection("news")}
            >
              <Link
                to="/app/fundamentals"
                className="flex h-12 items-center justify-center gap-2 rounded-full text-sm font-bold text-white transition-transform active:scale-[.98]"
                style={{ backgroundColor: accent }}
              >
                Open FUNDAMENTALS <ArrowRight className="size-4" />
              </Link>
            </PillSection>

            <PillSection
              icon="🤖"
              label="App Logo"
              open={!!openSections["logo"]}
              onToggle={() => toggleSection("logo")}
            >
              <AppLogoSection />
            </PillSection>

            <PillSection
              icon="🧭"
              label="Bottom Nav"
              open={!!openSections["bottomNav"]}
              onToggle={() => toggleSection("bottomNav")}
            >
              <BottomNavStyles />
            </PillSection>

            <PillSection
              icon="📈"
              label="Strategy Settings"
              open={!!openSections["strategy"]}
              onToggle={() => toggleSection("strategy")}
            >
              <StrategySettingsSection />
            </PillSection>

            {/* The bridge address is built into the app — this section only
                reports it and lets the user test the connection. */}
            <PillSection
              icon="🛰️"
              label="Trading Bridge"
              open={!!openSections["bridge"]}
              onToggle={() => toggleSection("bridge")}
            >
              <BridgeSettingsSection accent={accent} />
            </PillSection>
          </div>
        </main>
      </div>
      <FixedBottomNav />
      <DraggableBotPopup />
    </div>
  );
}

/**
 * App logo — upload the logo image once (e.g. the new EA Migrate robot from
 * your phone gallery) and it replaces the logo on EVERY screen: landing page,
 * auth pages, portal headers, admin console, welcome gate, chat bubble and
 * the browser tab icon. Reset brings back the built-in mascot.
 */
function AppLogoSection() {
  const { logoRef } = useBrand();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const handleUpload = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast.error("Choose an image file (PNG or JPG).");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      toast.error("That image is larger than 10MB.");
      return;
    }
    setBusy(true);
    saveImageBlob(file)
      .then((ref) => {
        setCustomLogo(ref);
        toast.success("Logo updated everywhere!");
      })
      .catch(() => toast.error("Could not save that image. Try again."))
      .finally(() => setBusy(false));
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-4">
        <span className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-2xl border border-white/15 bg-white/10">
          <BrandLogo className="size-full object-contain" />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-bold">
            {logoRef ? "Custom logo active" : "Built-in mascot active"}
          </p>
          <p className="mt-0.5 text-[12px] leading-relaxed text-white/50">
            Upload your logo once — it appears on every page and in the tab icon.
          </p>
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(event) => {
          handleUpload(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={busy}
          className="if-chip flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl border text-sm font-bold disabled:opacity-60"
        >
          <ImagePlus className="size-4" /> {busy ? "Saving..." : "Upload logo"}
        </button>
        {logoRef && (
          <button
            type="button"
            onClick={() => {
              void clearCustomLogo();
              toast.success("Back to the built-in mascot");
            }}
            className="if-chip flex h-12 items-center justify-center gap-2 rounded-2xl border px-4 text-sm font-bold"
          >
            <RotateCcw className="size-4" /> Reset
          </button>
        )}
      </div>
    </div>
  );
}
