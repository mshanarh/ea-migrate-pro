import { useEffect, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Apple,
  ArrowRight,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  Cloud,
  Gauge,
  Headphones,
  Instagram,
  Lock,
  MessageCircle,
  RotateCcw,
  Send,
  Server,
  ShieldCheck,
  Smartphone,
  Snowflake,
  Sparkles,
  Star,
  Terminal,
  UserCheck,
  UserPlus,
  X,
  Youtube,
} from "lucide-react";
import { motion } from "framer-motion";
import { Button } from "@/components/ui/button";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { BrandLogo } from "@/components/BrandLogo";
import { useSiteTheme } from "@/lib/site-theme";
import { SiteHeader } from "@/components/SiteHeader";
import { BrokerPromoPopup } from "@/components/BrokerPromoPopup";
import { BlackFridayPromoPopup } from "@/components/BlackFridayPromoPopup";
import heroPhone from "/ea-migrate-hero.jpg";

/**
 * PUBLIC LANDING PAGE — EA Migrate's mobile VPS shop window.
 *
 * Layout follows the ea-converter.com reference (hero → phone showcase →
 * update banner → why-us → access fee plans → setup guide → footer), rebuilt
 * on EA Migrate's own brand: obsidian dark by default, electric cyan / ice
 * blue accent, and the dynamic BrandLogo (Settings → App logo) in every logo
 * position, so no hardcoded logo file is ever painted over a custom one.
 */

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "EA Migrate" },
      {
        name: "description",
        content:
          "Host your Expert Advisor on the EA Migrate cloud VPS and trade from your phone. MT4 & MT5, 24/7 execution, news event trading and access plans from $39/month.",
      },
      { property: "og:title", content: "EA Migrate — Mobile VPS on the go" },
      { property: "og:url", content: "https://eamigratepro.vercel.app/" },
      { property: "og:site_name", content: "EA Migrate" },
      {
        name: "google-site-verification",
        content: "Esn1A0ZxxRa8u19Awb2qk0qvS6LLV6wKrP7iFBLN74A",
      },
      {
        property: "og:description",
        content:
          "Seamless VPS hosting for your EA on the go. MT4 & MT5, 24/7 uptime and low-latency execution from your phone.",
      },
      { property: "og:type", content: "website" },
      { property: "og:site_name", content: "EA Migrate" },
      { property: "og:image", content: "/logo.png" },
      { property: "og:image:alt", content: "EA Migrate logo" },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: "EA Migrate — Mobile VPS on the go" },
      { name: "google-site-verification", content: "Esn1A0ZxxRa8u19Awb2qk0qvS6LLV6wKrP7iFBLN74A" },
    ],
  }),
  component: Home,
});

const WHATSAPP_URL = "https://wa.me/27704950612";
const WHATSAPP_CHANNEL_URL = "https://whatsapp.com/channel/0029Vb92cNM2v1IlcPk9HN3U";
const WA_CHANNEL_HIDDEN_KEY = "eamp-whatsapp-channel-hidden-date";

const why = [
  {
    icon: Gauge,
    title: "Ultra-Fast Execution",
    body: "Latency as low as 1ms infrastructure capability, with precise market entries on every signal.",
  },
  {
    icon: ShieldCheck,
    title: "Secure Hosting",
    body: "Advanced cybersecurity and isolated terminal sessions keep your data and your account protected.",
  },
  {
    icon: Clock,
    title: "24/7 EA Hosting",
    body: "Keep your EAs running continuously without leaving your PC or phone switched on.",
  },
  {
    icon: CalendarClock,
    title: "News Event Trading",
    body: "Execute automated buy or sell rules around high-impact scheduled economic news.",
  },
  {
    icon: Snowflake,
    title: "Platform Freeze Protection",
    body: "A dedicated cloud buffer prevents terminal freezes during volatile NFP / CPI spikes.",
  },
  {
    icon: Lock,
    title: "Cutting-Edge Cybersecurity",
    body: "Real-time monitoring and anti-DDoS protection for your trading credentials.",
  },
  {
    icon: Headphones,
    title: "24/7 Support",
    body: "WhatsApp 070 495 0612 and eamigratepro@gmail.com are ready around the clock.",
  },
];

const plans = [
  {
    name: "Monthly Subscription",
    badge: "Per Month / PM",
    price: "ZAR 350",
    priceNote: "/ month",
    subtitle: "One recurring payment, 1 month of access. Cancel anytime.",
    features: [
      "Up to 3 EAs",
      "Android & iOS Mobile Access",
      "24/7 Cloud VPS Live",
      "MT4 & MT5 Supported",
      "24/7 Support",
    ],
    cta: "Get Started — Monthly",
    highlight: false,
  },
  {
    name: "Lifetime Access",
    badge: "Most Popular / Best Value",
    price: "ZAR 500",
    priceNote: "one-time",
    subtitle: "One-time payment, lifetime access. No recurring fees ever.",
    features: [
      "Unlimited EAs",
      "Android & iOS Mobile Access",
      "24/7 Cloud VPS Live",
      "MT4 & MT5 Supported",
      "All Strategy Modes (Breakout / Momentum / Scalper)",
      "Priority 24/7 Support",
      "Free Future Updates",
    ],
    cta: "Get Started — Lifetime",
    highlight: true,
  },
];

const chips = [
  { icon: Server, title: "Hosted 24/7", note: "Runs on EA Migrate servers" },
  { icon: Smartphone, title: "Phone locked?", note: "Your EA keeps trading" },
  { icon: CalendarClock, title: "News event trading", note: "Buy or sell around the news" },
  { icon: Gauge, title: "MT4 & MT5", note: "Android and iOS" },
];

const setupSteps = [
  "Choose your access plan above",
  "Get your licence key from your mentor",
  "Link your EA and MT4 / MT5 account in EA Migrate",
];

const checklist = [
  "Accurate Execution",
  "Latency as low as 1ms*",
  "MT4/MT5 Supported",
  "Unlimited Access",
];

type ChatMessage = { from: "bot" | "user"; text: string };

function LandingChatbot() {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      from: "bot",
      text: "Hi — I’m the EA Migrate bot. Ask me anything about the platform: what it is, hosting your EA, the AI scanner, licences & activation, the fundamentals calendar, payments, your trading account, support — I know it all.",
    },
  ]);

  const answer = (question: string) => {
    const text = question.toLowerCase();

    // ── Support & contact ────────────────────────────────────────────
    if (
      text.includes("support") ||
      text.includes("contact") ||
      text.includes("email") ||
      text.includes("help me") ||
      text.includes("reach") ||
      text.includes("whatsapp") ||
      text.includes("phone") ||
      text.includes("talk to")
    ) {
      return "You can reach the EA Migrate team any time:\n• Email: eamigratepro@gmail.com — we respond within 24 hours\n• WhatsApp: 070 495 0612 — real-time chat with support\n• The /support page has a full contact form too. If it's about your portal (approval, licence keys, MT5 connection), message WhatsApp with your registered email so we can find your account fast.";
    }

    // ── What is the platform ────────────────────────────────────────
    if (
      text.includes("what is") ||
      text.includes("what's") ||
      text.includes("about") ||
      text.includes("platform") ||
      text.includes("ea migrate") ||
      text.includes("tell me")
    ) {
      return "EA Migrate is a forex robot (EA) hosting platform for MT4 and MT5. Your mentor builds your Expert Advisor, hosts it 24/7 in the cloud, and issues you a licence key. You activate the key, connect your MT5 account, and the robot trades it — no VPS to rent, no coding, no keeping your PC on. There's also an AI chart scanner, a fundamentals economic calendar, and customisable app themes.";
    }

    // ── How it works / getting started ────────────────────────────
    if (
      text.includes("how") ||
      text.includes("work") ||
      text.includes("start") ||
      text.includes("step") ||
      text.includes("begin")
    ) {
      return "Getting started is 4 steps:\n1. Register on the signup page with your email — your portal is created instantly.\n2. Your mentor approves the portal and issues you a licence key (EMP-XXXX-XXXX-XXXX).\n3. Activate the key in the app and connect your MT5 account on the MetaTrader page.\n4. Turn the robot on — it trades 24/7 in the cloud, even with your phone off.";
    }

    // ── MT4 / MT5 / brokers ─────────────────────────────────────
    if (
      text.includes("mt4") ||
      text.includes("mt5") ||
      text.includes("broker") ||
      text.includes("metatrader")
    ) {
      return "EA Migrate supports MT4 and MT5 with any broker (Exness, Pepperstone, OctaFX, FBS, Deriv, XM, IC Markets and more). Your account stays with your broker — the platform hosts the EA and sends trade instructions through a secure connection. Demo and cent accounts work too, so you can test safely before going live.";
    }

    // ── AI Scanner ──────────────────────────────────────────────
    if (text.includes("scan") || text.includes("chart") || text.includes("signal")) {
      return "The AI Scanner: upload or snap a chart, pick one of your EA's configured pairs, and get an instant signal setup — direction (BUY/SELL), lot size and max trades. One tap executes: the platform opens the broker connection, sends the trades, then closes the connection automatically.";
    }

    // ── Fundamentals / calendar ─────────────────────────────────
    if (
      text.includes("fundamental") ||
      text.includes("calendar") ||
      text.includes("news") ||
      text.includes("economic") ||
      text.includes("session")
    ) {
      return "The FUNDAMENTALS page (Settings → Fundamentals) shows this week's real economic calendar from ForexFactory: every event with time, currency, impact level (bulls), forecast (FC) and previous (PREV) values. It also shows the four market sessions — Sydney, Tokyo, London and New York — glowing live with open/close countdowns. Tap a session to filter events to that region's currencies, or use the HIGH IMPACT and TODAY/TOMORROW/ALL WEEK filters.";
    }

    // ── Licences & activation ───────────────────────────────────
    if (
      text.includes("licen") ||
      text.includes("key") ||
      text.includes("activat") ||
      text.includes("emp-")
    ) {
      return "Licence keys look like EMP-XXXX-XXXX-XXXX and are issued by your mentor after your portal is approved. Activate one on the Activate page in the app: enter the key exactly as you received it (no spaces). Each key is locked to a single trading account and can be paused or expired by your mentor. Lost your key? Ask your mentor or contact support at eamigratepro@gmail.com.";
    }

    // ── Payments ────────────────────────────────────────────────
    if (
      text.includes("price") ||
      text.includes("cost") ||
      text.includes("payment") ||
      text.includes("pay") ||
      text.includes("subscription") ||
      text.includes("free") ||
      text.includes("refund") ||
      text.includes("plan")
    ) {
      return "Two access plans:\n\n• Monthly — ZAR 350 per month for up to 3 EAs, cancel anytime.\n• Lifetime — ZAR 500 once, unlimited EAs, every strategy mode, priority support and free future updates.\n\nAfter you pay, send your proof of payment to eamigratepro@gmail.com with your account email and which plan you chose (Monthly or Lifetime). The mentor marks your account paid, then the app opens the next time you sign in with that email.";
    }

    // ── Trading account safety ──────────────────────────────────
    if (
      text.includes("safe") ||
      text.includes("secure") ||
      text.includes("password") ||
      text.includes("withdraw") ||
      text.includes("risk") ||
      text.includes("scam")
    ) {
      return "Your funds stay in YOUR broker account — the platform never withdraws and never holds your money. The hosted robot only sends trade instructions through an encrypted connection, and you can disconnect your MT5 account any time from the MetaTrader page. As with any trading, losses are possible — trade responsibly and start on a demo account.";
    }

    // ── Robot / hosting behaviour ───────────────────────────────
    if (
      text.includes("host") ||
      text.includes("vps") ||
      text.includes("cloud") ||
      text.includes("phone") ||
      text.includes("offline") ||
      text.includes("24") ||
      text.includes("robot") ||
      text.includes("ea ") ||
      text.includes("build")
    ) {
      return "Your EA is hosted in the cloud 24/7 — no VPS to rent and no need to keep your phone or PC on. Your mentor builds the robot from your strategy, you activate it with your licence key, and it executes trades on your MT4/MT5 account around the clock. You can watch it live from the app and stop it whenever you like.";
    }

    // ── App customisation ───────────────────────────────────────
    if (
      text.includes("theme") ||
      text.includes("custom") ||
      text.includes("colour") ||
      text.includes("color") ||
      text.includes("font") ||
      text.includes("music") ||
      text.includes("background") ||
      text.includes("settings")
    ) {
      return "Open Settings in the app to make it yours: accent colours, interface themes, fonts, background animations, music (even your own uploads or a Spotify link), your own logo, and the Fundamentals calendar. Everything applies instantly and is saved on your device.";
    }

    // ── Portal approval / account issues ────────────────────────
    if (
      text.includes("pending") ||
      text.includes("approv") ||
      text.includes("register") ||
      text.includes("sign up") ||
      text.includes("signup") ||
      text.includes("account") ||
      text.includes("login") ||
      text.includes("password")
    ) {
      return "Register with your email on the signup page and your portal is created instantly — it just needs a quick approval before your mentor issues keys. Already registered? Sign in with the same email on any device. Waiting too long on approval, or trouble signing in? Message WhatsApp (070 495 0612) or email eamigratepro@gmail.com with your registered email.";
    }

    // ── Fallback: full summary ──────────────────────────────────
    return "Here's what I know about EA Migrate:\n• WHAT: forex EA hosting for MT4/MT5 — your mentor builds the robot, the cloud runs it 24/7\n• START: pick a plan → get your licence key → activate it → connect MT5 → robot on\n• PLANS: $39/month (3 EAs) or lifetime (unlimited EAs)\n• AI SCANNER: upload a chart, get a signal setup, execute in one tap\n• FUNDAMENTALS: live economic calendar + market sessions\n• SAFETY: your funds stay at your broker; disconnect any time\n• CUSTOMISE: themes, colours, fonts, music and your own logo\nAsk me about any of these — or for support: eamigratepro@gmail.com / WhatsApp 070 495 0612.";
  };

  const send = (value = input) => {
    const question = value.trim();
    if (!question) return;
    setMessages((current) => [
      ...current,
      { from: "user", text: question },
      { from: "bot", text: answer(question) },
    ]);
    setInput("");
  };

  return (
    <div className="fixed right-4 bottom-20 z-[9998] flex flex-col items-end gap-3">
      {open && (
        <div className="max-w-[360px] overflow-hidden rounded-3xl border border-primary/30 bg-background/95 shadow-2xl backdrop-blur-xl">
          <div className="flex items-center gap-3 border-b border-border/60 bg-card/80 px-4 py-3">
            <BrandLogo alt="EA Migrate" className="size-10 rounded-full border-2 border-primary object-contain" />
            <div className="min-w-0 flex-1">
              <p className="font-bold">EA Migrate assistant</p>
              <p className="text-xs text-primary">Online · Ask anything</p>
            </div>
            <button
              type="button"
              aria-label="Close chatbot"
              onClick={() => setOpen(false)}
              className="text-xl text-muted-foreground hover:text-foreground"
            >
              ×
            </button>
          </div>
          <div className="max-h-72 space-y-3 overflow-y-auto p-4" aria-live="polite">
            {messages.map((message, index) => (
              <div
                key={index}
                className={
                  message.from === "user"
                    ? "ml-8 rounded-2xl rounded-br-md bg-primary px-3 py-2 text-sm text-primary-foreground"
                    : "mr-8 rounded-2xl rounded-bl-md bg-card px-3 py-2 text-sm whitespace-pre-line text-foreground"
                }
              >
                {message.text}
              </div>
            ))}
          </div>
          <div className="flex flex-wrap gap-2 px-4 pb-3">
            {["How does it work?", "Access plans", "Support email", "Is it safe?"].map((question) => (
              <button
                key={question}
                type="button"
                onClick={() => send(question)}
                className="rounded-full border border-primary/30 px-3 py-1.5 text-[11px] font-semibold text-primary transition-colors hover:bg-primary/10"
              >
                {question}
              </button>
            ))}
          </div>
          <form
            className="flex gap-2 border-t border-border/60 p-3"
            onSubmit={(event) => {
              event.preventDefault();
              send();
            }}
          >
            <input
              value={input}
              onChange={(event) => setInput(event.target.value)}
              placeholder="Ask about EA Migrate..."
              aria-label="Message the EA Migrate assistant"
              className="min-w-0 flex-1 rounded-full border border-border/70 bg-card/60 px-4 py-2 text-sm outline-none focus:border-primary"
            />
            <button
              type="submit"
              aria-label="Send message"
              className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground"
            >
              <Send className="size-4" />
            </button>
          </form>
        </div>
      )}
      <motion.button
        type="button"
        aria-label={open ? "Close EA Migrate assistant" : "Open EA Migrate assistant"}
        onClick={() => setOpen((value) => !value)}
        whileHover={{ scale: 1.05 }}
        whileTap={{ scale: 0.95 }}
        className="relative flex size-14 items-center justify-center rounded-full border-2 border-primary bg-background/80 p-1.5 shadow-[var(--glow)] backdrop-blur-sm"
      >
        <BrandLogo alt="" className="size-full object-contain" />
        <span className="absolute right-0 bottom-0 size-4 rounded-full border-2 border-background bg-site-cyan" />
        <MessageCircle className="absolute -top-1 -right-1 size-5 rounded-full bg-primary p-1 text-primary-foreground" />
      </motion.button>
    </div>
  );
}

/** Local calendar day (YYYY-MM-DD) — the popup stays hidden for that day. */
function localDayKey(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

/** Floating WhatsApp channel card pinned below the header (never over it). */
function WhatsAppChannelPopup() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    try {
      if (window.localStorage.getItem(WA_CHANNEL_HIDDEN_KEY) === localDayKey()) return;
      setVisible(true);
    } catch {
      setVisible(true);
    }
  }, []);

  if (!visible) return null;

  const dismiss = () => {
    try {
      window.localStorage.setItem(WA_CHANNEL_HIDDEN_KEY, localDayKey());
    } catch {
      /* saved for this view only when storage is blocked */
    }
    setVisible(false);
  };

  return (
    <motion.aside
      initial={{ opacity: 0, y: -10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, ease: "easeOut" }}
      aria-label="Join our WhatsApp Channel"
      className="fixed top-20 right-4 left-4 z-[9997] mx-auto w-auto max-w-[380px] sm:right-5 sm:left-auto sm:mx-0 sm:w-[360px]"
    >
      <div className="landing-wa landing-float-wa rounded-[1.4rem] border border-border/70 bg-card/95 p-4 shadow-[var(--site-shadow-float)] ring-1 ring-primary/10 backdrop-blur-xl">
        <div className="flex items-start gap-3">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-[var(--wa-green)] text-[var(--wa-ink)]">
            <MessageCircle className="size-6 fill-current" />
          </span>
          <div className="min-w-0 flex-1 text-left">
            <p className="text-[15px] leading-tight font-extrabold text-foreground">
              Join our WhatsApp Channel.
            </p>
            <p className="mt-1 text-xs leading-snug text-muted-foreground">
              Stay ahead. Get the latest EA Migrate updates.
            </p>
          </div>
          <button
            type="button"
            onClick={dismiss}
            aria-label="Close WhatsApp channel popup"
            className="flex size-8 shrink-0 items-center justify-center rounded-full border border-border/70 bg-background/40 text-muted-foreground transition-colors hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
        <a
          href={WHATSAPP_CHANNEL_URL}
          target="_blank"
          rel="noreferrer"
          className="mt-3 flex h-11 w-full items-center justify-center gap-2 rounded-full bg-[var(--wa-green)] text-sm font-bold text-[var(--wa-green-ink)] transition-[filter] hover:brightness-110"
        >
          Join now <ArrowRight className="size-4" />
        </a>
        <div aria-hidden className="mt-3 h-[3px] w-full overflow-hidden rounded-full bg-border/70">
          <span className="block h-full w-1/3 rounded-full bg-[var(--wa-green)]" />
        </div>
      </div>
    </motion.aside>
  );
}

function Home() {
  const [installResult, setInstallResult] = useState<string | null>(null);
  useSiteTheme();

  // Register the pass-through service worker (no caching) — best-effort.
  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* the buttons still work without it */
    });
  }, []);

  /** Android download: the REAL APK file — built and signed by GitHub Actions. */
  const handleAndroidDownload = async () => {
    try {
      setInstallResult("Downloading the EA Migrate APK…");
      const response = await fetch("/ea-migrate.apk");
      if (!response.ok) throw new Error("not built yet");
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "ea-migrate.apk";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setInstallResult("Downloaded ✓ — open it and allow “Install from this source” when Android asks.");
    } catch {
      setInstallResult("The APK is building — try again in a few minutes.");
    }
  };

  return (
    /* PUBLIC PAGE — `data-eamp-no-cycle` keeps the app-wide tap gesture
       (Settings → colour cycle) from ever running here. The landing page is
       marketing: no bot cycle, no theme mutation, no app logic of any kind. */
    <div
      data-eamp-no-cycle
      className="min-h-screen w-full max-w-[100vw] overflow-x-hidden bg-background text-foreground"
      /* THE MARKETING THEME — deep navy + electric blue. The palette lives in
         styles.css under html.site-theme (published by useSiteTheme below), so
         every token utility on this page and in its portalled dialogs paints
         from the same place. */
    >
      <SiteHeader />

      {/* Landing-only motion: continuous slow float after each entrance. */}
      <style>{`
        @keyframes landingFloatA { 0%, 100% { transform: translate3d(0, 0, 0); } 50% { transform: translate3d(0, -8px, 0); } }
        @keyframes landingFloatB { 0%, 100% { transform: translate3d(0, 0, 0); } 50% { transform: translate3d(0, -7px, 0); } }
        @keyframes landingFloatC { 0%, 100% { transform: translate3d(0, 0, 0); } 50% { transform: translate3d(0, -9px, 0); } }
        .landing-float-route { animation: landingFloatB 5.6s ease-in-out infinite; animation-delay: -1.6s; will-change: transform; }
        .landing-float-hero { animation: landingFloatA 5s ease-in-out infinite; animation-delay: -2.8s; will-change: transform; }
        .landing-float-wa { animation: landingFloatC 6s ease-in-out infinite; animation-delay: -0.9s; will-change: transform; }
        .landing-wa { --wa-green: #25d366; --wa-green-ink: #062b14; --wa-ink: #ffffff; }
        @media (prefers-reduced-motion: reduce) {
          .landing-float-route, .landing-float-hero, .landing-float-wa { animation: none; }
        }
      `}</style>

      <WhatsAppChannelPopup />

      <main>
        {/* ── HERO ──────────────────────────────────────────────────── */}
        <section className="relative overflow-hidden hero-glow">
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 -top-32 h-72 bg-[image:var(--gradient-hero)]"
          />
          <div className="relative mx-auto max-w-5xl px-5 pt-12 pb-16 text-center sm:pt-16">
            <motion.div
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.45, ease: "easeOut" }}
              className="flex items-center justify-center gap-3"
            >
              <BrandLogo alt="EA Migrate" className="size-10 object-contain" />
              <span className="text-sm font-black tracking-[0.28em] text-foreground uppercase sm:text-base">
                EA Migrate
              </span>
            </motion.div>

                          <motion.h1
              initial={{ opacity: 0, y: 22 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.55, delay: 0.06, ease: [0.22, 1, 0.36, 1] }}
              className="mt-7 text-[2.55rem] leading-[0.95] font-black tracking-tight text-foreground uppercase sm:text-6xl lg:text-7xl"
            >
              EA Migrate
              <br />
              <span className="text-primary [text-shadow:var(--text-glow)]">
                Mobile VPS on the go
              </span>
            </motion.h1>

            <motion.p
              initial={{ opacity: 0, y: 22 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.55, delay: 0.12, ease: [0.22, 1, 0.36, 1] }}
              className="mx-auto mt-6 max-w-xl text-[15px] leading-relaxed text-muted-foreground sm:text-lg"
            >
              Seamless VPS hosting for your EA on the go. Convert your Expert Advisor into a
              mobile trading bot while it remains hosted securely on our servers for
              uninterrupted trading, low-latency execution, and 24/7 uptime.
            </motion.p>

            <motion.div
              initial={{ opacity: 0, y: 22 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.55, delay: 0.18, ease: [0.22, 1, 0.36, 1] }}
              className="mx-auto mt-8 flex w-full max-w-sm flex-col gap-3"
            >
              <button
                type="button"
                onClick={() => void handleAndroidDownload()}
                className="site-cta flex h-14 w-full items-center justify-center gap-2 rounded-full text-base font-bold active:scale-[0.99]"
              >
                <Smartphone className="size-5" /> Download Android
              </button>
              <a
                href="/app"
                className="flex h-14 w-full items-center justify-center gap-2 rounded-full bg-card text-base font-bold text-foreground ring-1 ring-border transition hover:bg-secondary active:scale-[0.99]"
              >
                <Apple className="size-5" /> Download iOS
              </a>
              {installResult && (
                <p className="text-center text-sm font-semibold text-primary">{installResult}</p>
              )}
            </motion.div>

            <motion.div
              initial={{ opacity: 0, y: 18 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.55, delay: 0.24, ease: [0.22, 1, 0.36, 1] }}
              className="mx-auto mt-5 flex w-full max-w-sm flex-col items-stretch gap-2.5"
            >
              <Link
                to="/signup"
                className="relative flex h-12 items-center justify-center gap-2 rounded-full bg-card text-sm font-bold text-foreground ring-1 ring-border transition hover:bg-secondary"
              >
                <UserPlus className="size-4 text-primary" />
                Mentor Sign Up [FREE]
                <span className="absolute -top-2 right-3 rounded-full bg-primary px-2 py-0.5 text-[10px] font-black tracking-wide text-primary-foreground uppercase shadow-[var(--site-glow-chip)]">
                  Free
                </span>
              </Link>
              <Link
                to="/app/activate"
                className="flex h-12 items-center justify-center gap-2 rounded-full border border-primary/40 bg-primary/5 text-sm font-semibold text-primary transition hover:bg-primary/10"
              >
                <RotateCcw className="size-4" /> Reactivate
              </Link>
            </motion.div>

            <div className="mt-9 flex flex-col items-center gap-2 text-sm text-muted-foreground sm:flex-row sm:justify-center sm:gap-3">
              <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                <ShieldCheck className="size-4 text-primary" /> 100% EA execution guarantee
              </span>
              <span aria-hidden className="hidden text-border sm:inline">
                |
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="flex items-center gap-0.5">
                  {[0, 1, 2, 3, 4].map((i) => (
                    <Star key={i} className="size-3.5 fill-primary text-primary" />
                  ))}
                </span>
                4.8/5 from 337+ reviews
              </span>
            </div>
          </div>

          {/* ── INTERACTIVE PHONE SHOWCASE ─────────────────────────── */}
          <div className="relative mx-auto max-w-4xl px-5 pb-20">
            <div className="relative mx-auto mt-2 w-full max-w-[340px] sm:max-w-[360px]">
              {/* Your Automation Route — a dark glass card floating over the phone edge */}
              <motion.div
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.5, delay: 0.3, ease: [0.22, 1, 0.36, 1] }}
                className="relative z-20 -mb-5 w-[92%] sm:w-[88%] lg:absolute lg:top-[129px] lg:-left-[246px] lg:mb-0 lg:w-[270px]"
              >
                <div className="landing-float-route w-full rounded-[1.4rem] border border-border/70 bg-card/80 p-4 text-left shadow-[var(--site-shadow-float)] ring-1 ring-primary/10 backdrop-blur-xl lg:p-3">
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 max-w-[150px] text-[9px] leading-tight font-bold tracking-[0.14em] text-foreground uppercase sm:text-[10px] sm:tracking-[0.16em]">
                    YOUR AUTOMATION ROUTE
                  </p>
                  <a
                    href="#how"
                    className="shrink-0 rounded-full border border-border/80 bg-background/40 px-2 py-1.5 text-[9px] leading-none font-bold tracking-[0.06em] whitespace-nowrap text-muted-foreground uppercase transition-colors hover:border-primary/60 hover:text-primary"
                  >
                    HOW IT WORKS
                  </a>
                </div>

                <div aria-hidden className="my-3 h-px w-full bg-border/70 lg:my-2" />

                <div className="grid grid-cols-[minmax(0,1fr)_20px_minmax(0,1fr)_20px_minmax(0,1fr)] items-start">
                  <div className="flex min-w-0 flex-col items-center text-center">
                    <span className="flex size-9 items-center justify-center rounded-full border border-border/80 bg-background/40 text-primary lg:size-8">
                      <UserCheck className="size-4" strokeWidth={1.7} />
                    </span>
                    <span className="mt-2 text-[10px] leading-[1.3] font-semibold text-foreground/90 sm:text-[11px] lg:mt-1.5">
                      Mentor strategy
                    </span>
                  </div>
                  <div aria-hidden className="relative mt-[17px] flex h-0.5 items-center lg:mt-[15px]">
                    <span className="h-px w-full bg-border/80" />
                    <span className="absolute top-1/2 left-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary shadow-[0_0_10px_var(--primary)]" />
                  </div>
                  <div className="flex min-w-0 flex-col items-center text-center">
                    <span className="flex size-9 items-center justify-center rounded-full border border-border/80 bg-background/40 text-primary lg:size-8">
                      <Cloud className="size-4" strokeWidth={1.7} />
                    </span>
                    <span className="mt-2 text-[10px] leading-[1.3] font-semibold text-foreground/90 sm:text-[11px] lg:mt-1.5">
                      EA Migrate Pro servers
                    </span>
                  </div>
                  <div aria-hidden className="relative mt-[17px] flex h-0.5 items-center lg:mt-[15px]">
                    <span className="h-px w-full bg-border/80" />
                    <span className="absolute top-1/2 left-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary shadow-[0_0_10px_var(--primary)]" />
                  </div>
                  <div className="flex min-w-0 flex-col items-center text-center">
                    <span className="flex size-9 items-center justify-center rounded-full border border-border/80 bg-background/40 text-primary lg:size-8">
                      <Terminal className="size-4" strokeWidth={1.7} />
                    </span>
                    <span className="mt-2 text-[10px] leading-[1.3] font-semibold text-foreground/90 sm:text-[11px] lg:mt-1.5">
                      Your MT4 or MT5
                    </span>
                  </div>
                </div>

                <div aria-hidden className="my-3 h-px w-full bg-border/70 lg:my-2" />

                <div className="flex items-center justify-between gap-2 text-[10px] font-medium sm:text-[11px]">
                  <span className="inline-flex items-center gap-1.5 font-semibold whitespace-nowrap text-primary">
                    <span aria-hidden className="relative flex size-1.5">
                      <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary opacity-60" />
                      <span className="relative inline-flex size-1.5 rounded-full bg-primary shadow-[0_0_8px_var(--primary)]" />
                    </span>
                    Hosted online
                  </span>
                  <span className="whitespace-nowrap text-muted-foreground">Phone can be off</span>
                </div>
                </div>
              </motion.div>

              <div className="relative mx-auto w-full">
              {/* glow behind the device */}
              <div
                aria-hidden
                className="site-halo pointer-events-none absolute inset-0 -z-10 scale-125 rounded-[50%] blur-2xl"
              />
              {/* side screenshots — desktop only, they read as depth */}
              <div
                aria-hidden
                className="pointer-events-none absolute top-8 -left-24 hidden h-[86%] w-[150px] rotate-[-8deg] overflow-hidden rounded-[2rem] opacity-40 ring-1 ring-border lg:block"
              >
                <img src={heroPhone} alt="" className="size-full object-cover" />
              </div>
              <div
                aria-hidden
                className="pointer-events-none absolute top-8 -right-24 hidden h-[86%] w-[150px] rotate-[8deg] overflow-hidden rounded-[2rem] opacity-40 ring-1 ring-border lg:block"
              >
                <img src={heroPhone} alt="" className="size-full object-cover" />
              </div>

              <motion.div
                initial={{ opacity: 0, y: 28 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.6, delay: 0.1, ease: [0.22, 1, 0.36, 1] }}
                className="relative"
              >
                <div className="landing-float-hero relative overflow-hidden rounded-[2.6rem] border border-border bg-card p-2.5 shadow-[var(--glow)]">
                  <div className="absolute top-3.5 left-1/2 z-10 h-1.5 w-16 -translate-x-1/2 rounded-full bg-muted-foreground/30" />
                  <img
                    src={heroPhone}
                    alt="EA Migrate app hosting an Expert Advisor on a phone"
                    className="w-full rounded-[2.1rem] object-cover"
                    loading="eager"
                    decoding="async"
                  />
                </div>
              </motion.div>

              {/* floating feature chips */}
              {chips.map((chip, index) => {
                const positions = [
                  "top-14 -left-3 sm:-left-10",
                  "top-[38%] -right-3 sm:-right-10",
                  "bottom-24 -left-3 sm:-left-10",
                  "bottom-6 -right-3 sm:-right-10",
                ];
                return (
                  <motion.div
                    key={chip.title}
                    initial={{ opacity: 0, scale: 0.9 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={{ duration: 0.4, delay: 0.35 + index * 0.1 }}
                    className={`pointer-events-none absolute ${positions[index]} w-[152px] rounded-2xl border border-border/70 bg-card/95 p-2.5 shadow-[var(--site-shadow-float)] backdrop-blur sm:w-[186px] sm:p-3`}
                  >
                    <div className="flex items-start gap-2">
                      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
                        <chip.icon className="size-3.5" />
                      </span>
                      <div className="min-w-0">
                        <p className="text-[11px] leading-tight font-bold text-foreground sm:text-xs">
                          {chip.title}
                        </p>
                        <p className="mt-0.5 text-[10px] leading-tight text-muted-foreground sm:text-[11px]">
                          {chip.note}
                        </p>
                      </div>
                    </div>
                  </motion.div>
                );
              })}
              </div>
            </div>
          </div>
        </section>

        {/* ── UPDATE BANNER ─────────────────────────────────────────── */}
        <section className="mx-auto max-w-3xl px-5 pb-6">
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-60px" }}
            transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }}
            className="panel p-6 sm:p-8"
          >
            <span className="inline-flex items-center gap-1.5 rounded-full bg-gradient-to-r from-primary/20 to-site-cyan/20 px-3 py-1 text-[11px] font-black tracking-[0.16em] text-primary uppercase ring-1 ring-primary/30">
              <Sparkles className="size-3.5" /> New Update
            </span>
            <h2 className="mt-4 text-2xl font-black tracking-tight text-foreground sm:text-3xl">
              EA Migrate for Android is here
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
              The full mobile VPS in your pocket — hosted terminals, news-event trading, live
              scanner and 24/7 execution.
            </p>
            <button
              type="button"
              onClick={() => void handleAndroidDownload()}
              className="site-cta mt-5 flex h-12 w-full items-center justify-center gap-2 rounded-full text-sm font-bold"
            >
              <Smartphone className="size-4" /> Download Android
            </button>
          </motion.div>
        </section>

        {/* ── WHY CHOOSE ────────────────────────────────────────────── */}
        <section id="how" className="mx-auto max-w-6xl scroll-mt-20 px-5 py-16">
          <h2 className="text-center text-3xl font-black tracking-tight text-foreground uppercase sm:text-4xl">
            Why choose <span className="text-primary">EA Migrate</span>?
          </h2>
          <p className="mx-auto mt-3 max-w-lg text-center text-sm text-muted-foreground sm:text-base">
            One platform for hosting, execution and news trading — built so your robot never
            needs your PC again.
          </p>

          <div className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {why.map((item, index) => (
              <motion.article
                key={item.title}
                initial={{ opacity: 0, y: 22 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, margin: "-50px" }}
                transition={{ duration: 0.45, delay: (index % 3) * 0.06, ease: [0.22, 1, 0.36, 1] }}
                className="panel p-6 text-center"
              >
                <span className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-primary/12 text-primary ring-1 ring-primary/25">
                  <item.icon className="size-6" strokeWidth={1.6} />
                </span>
                <h3 className="mt-4 text-base font-bold text-foreground sm:text-lg">{item.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{item.body}</p>
              </motion.article>
            ))}
          </div>

          <p className="mt-8 text-center text-[11px] leading-relaxed text-muted-foreground/80">
            *Latency as low as 1ms describes our infrastructure capability. Actual execution
            speed depends on your broker, network and market conditions, and is not guaranteed.
          </p>
        </section>

        {/* ── ACCESS FEE PLANS ──────────────────────────────────────── */}
        <section
          id="plans"
          className="border-y border-border/60 bg-[image:var(--gradient-section)]"
        >
          <div className="mx-auto max-w-5xl px-5 py-16">
            <h2 className="text-center text-3xl font-black tracking-tight text-foreground sm:text-4xl">
              Access Fee Plan
            </h2>
            <p className="mx-auto mt-3 max-w-md text-center text-sm text-muted-foreground">
              Pick the access that suits you. Both plans include the mobile app, cloud VPS and
              MT4 / MT5 support.
            </p>

            <div className="mt-10 grid gap-6 lg:grid-cols-2">
              {plans.map((plan, index) => (
                <motion.div
                  key={plan.name}
                  initial={{ opacity: 0, y: 24 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true, margin: "-50px" }}
                  transition={{ duration: 0.5, delay: index * 0.08, ease: [0.22, 1, 0.36, 1] }}
                  className={`panel relative flex flex-col p-6 sm:p-8 ${
                    plan.highlight
                      ? "border-primary/50 shadow-[var(--site-glow-card)]"
                      : ""
                  }`}
                >
                  {plan.highlight && (
                    <span className="site-cta absolute -top-3 left-1/2 -translate-x-1/2 rounded-full px-3 py-1 text-[10px] font-black tracking-[0.14em] whitespace-nowrap uppercase">
                      Most Popular · Best Value
                    </span>
                  )}

                  <p className="text-center text-xl font-bold text-foreground">{plan.name}</p>
                  <p className="mt-1 text-center text-[10px] font-semibold tracking-[0.18em] text-primary uppercase">
                    {plan.badge}
                  </p>

                  <div className="mt-4 text-center">
                    <span className="text-4xl font-black tracking-tight text-foreground sm:text-5xl">
                      {plan.price}
                    </span>
                    {plan.priceNote && (
                      <span className="ml-1 text-sm font-medium text-muted-foreground">
                        {plan.priceNote}
                      </span>
                    )}
                    <p className="mx-auto mt-3 max-w-[18rem] text-[11px] leading-relaxed tracking-wide text-muted-foreground uppercase">
                      {plan.subtitle}
                    </p>
                  </div>

                  <ul className="mt-6 flex-1 space-y-3">
                    {plan.features.map((feature) => (
                      <li key={feature} className="flex items-start gap-2.5 text-sm">
                        <Check className="mt-0.5 size-4 shrink-0 text-primary" strokeWidth={3} />
                        <span className="text-foreground/90">{feature}</span>
                      </li>
                    ))}
                  </ul>

                  <div className="mt-7">
                    <Link
                      to="/signup"
                      className="site-cta flex h-12 w-full items-center justify-center gap-2 rounded-full text-sm font-bold"
                    >
                      Get started <ArrowRight className="size-4" />
                    </Link>
                  </div>
                </motion.div>
              ))}
            </div>

            <p className="mt-6 text-center text-xs text-muted-foreground">
              Already have a key?{" "}
              <Link to="/app/activate" className="font-semibold text-primary hover:underline">
                Activate it here
              </Link>
              .
            </p>

            <p className="mt-6 text-center text-xs text-muted-foreground">
              Need help?{" "}
              <Link to="/support" className="font-semibold text-primary hover:underline">
                talk to support
              </Link>
              .
            </p>
          </div>
        </section>

        {/* ── SETUP GUIDE ───────────────────────────────────────────── */}
        <section className="mx-auto max-w-4xl px-5 py-16">
          <h2 className="text-center text-3xl font-black tracking-tight text-foreground sm:text-4xl">
            How to setup
            <br className="sm:hidden" /> your <span className="text-primary">mobile VPS!</span>
          </h2>

          <ol className="mx-auto mt-10 max-w-md space-y-8">
            {setupSteps.map((step, index) => (
              <motion.li
                key={step}
                initial={{ opacity: 0, y: 18 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, margin: "-40px" }}
                transition={{ duration: 0.4, delay: index * 0.08 }}
                className="relative flex items-start gap-4"
              >
                <span className="site-cta flex size-11 shrink-0 items-center justify-center rounded-full text-base font-black">
                  {index + 1}
                </span>
                <p className="pt-2 text-base leading-snug text-foreground">{step}</p>
              </motion.li>
            ))}
          </ol>

          <div className="panel mx-auto mt-12 max-w-md p-6">
            <ul className="grid gap-3 sm:grid-cols-2">
              {checklist.map((item) => (
                <li key={item} className="flex items-center gap-2 text-sm">
                  <CheckCircle2 className="size-4 shrink-0 text-primary" />
                  <span className="text-foreground/90">{item}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="mt-10 flex flex-col items-center gap-3 sm:flex-row sm:justify-center">
            <Button asChild size="lg" className="h-12 w-full rounded-full px-7 text-sm font-bold sm:w-auto">
              <a href="#plans">Choose your plan</a>
            </Button>
            <Button
              asChild
              size="lg"
              variant="outline"
              className="h-12 w-full rounded-full px-7 text-sm font-semibold sm:w-auto"
            >
              <Link to="/support">Talk to support</Link>
            </Button>
          </div>
        </section>
      </main>

      {/* ── FOOTER ─────────────────────────────────────────────────── */}
      <footer className="border-t border-border/60 bg-[var(--site-footer)]">
        <div className="mx-auto w-full max-w-6xl overflow-hidden px-5">
          <Accordion type="single" collapsible>
            <AccordionItem value="legal" className="border-border/60">
              <AccordionTrigger className="py-6 text-base text-muted-foreground hover:no-underline">
                Terms &amp; Conditions, Refund Policy and Legal
              </AccordionTrigger>
              <AccordionContent className="pb-6 text-sm leading-relaxed text-muted-foreground">
                Trading foreign exchange carries a high level of risk and may not be suitable
                for every investor. Past performance of an Expert Advisor does not guarantee
                future results. Subscriptions renew automatically and may be cancelled at any
                time; refunds are handled case by case within 14 days of purchase. Licence keys
                are locked to one trading account and may not be resold or shared. EA Migrate
                never holds your funds and never withdraws from your broker account.
              </AccordionContent>
            </AccordionItem>
          </Accordion>

          <div className="py-10">
            <div className="flex items-center gap-2.5">
              <BrandLogo alt="EA Migrate" className="size-9 object-contain" />
              <span className="text-base font-black tracking-tight text-foreground uppercase">
                EA <span className="text-primary">Migrate</span>
              </span>
            </div>
            <p className="mt-5 max-w-md text-sm text-muted-foreground">
              Hosted EA execution for MT4 &amp; MT5 — on your phone, around the clock.
            </p>
            <p className="mt-4 text-sm text-muted-foreground">
              © EA Migrate {new Date().getFullYear()}. All rights reserved.
            </p>
            <div className="mt-5 flex flex-wrap items-center gap-4 text-sm text-muted-foreground">
              <Link to="/support" className="transition hover:text-primary">
                Support
              </Link>
              <Link to="/signin" className="transition hover:text-primary">
                Mentor Sign In
              </Link>
              <a href={WHATSAPP_URL} target="_blank" rel="noreferrer" className="transition hover:text-primary">
                WhatsApp 070 495 0612
              </a>
              <a href="mailto:eamigratepro@gmail.com" className="transition hover:text-primary">
                eamigratepro@gmail.com
              </a>
            </div>
            <div className="mt-6 flex gap-3">
              {[Youtube, Send, Instagram].map((Icon, i) => (
                <a
                  key={i}
                  href="#"
                  aria-label="Social link"
                  className="flex size-11 items-center justify-center rounded-full border border-border/70 bg-card/50 text-muted-foreground transition-colors hover:text-primary"
                >
                  <Icon className="size-5" />
                </a>
              ))}
            </div>
          </div>
        </div>
      </footer>

      {/* Floating WhatsApp contact — the always-on support line. */}
      <a
        href={WHATSAPP_CHANNEL_URL}
        target="_blank"
        rel="noreferrer"
        aria-label="Join the EA Migrate WhatsApp Channel"
        className="site-cta fixed bottom-5 left-4 z-[9998] flex size-14 items-center justify-center rounded-full"
      >
        <MessageCircle className="size-7 fill-current" />
      </a>

      <LandingChatbot />
      <BlackFridayPromoPopup />
      <BrokerPromoPopup />
    </div>
  );
}
