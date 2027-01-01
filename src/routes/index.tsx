import { useEffect, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Apple,
  ArrowRight,
  BarChart3,
  Check,
  Cloud,
  Copy,
  Home as HomeIcon,
  Info,
  Instagram,
  MessageCircle,
  Music2,
  Play,
  ScanSearch,
  Send,
  Settings,
  ShieldCheck,
  Smartphone,
  Square,
  Terminal,
  UserCheck,
  Users,
  X,
  Zap,
} from "lucide-react";
import { motion } from "framer-motion";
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
import { LifetimePromoPopup, LIFETIME_DEADLINE_MS } from "@/components/LifetimePromoPopup";

/**
 * PUBLIC LANDING PAGE — EA Migrate Pro.
 *
 * Mobile-first marketing page: hero → two bot phone showcases → why choose →
 * comparison table → FAQ → get started → footer. Uses the public site theme
 * tokens (html.site-theme) so light/dark and the brand accent stay in sync.
 */

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "EA Migrate Pro" },
      {
        name: "description",
        content:
          "Host your Expert Advisor on the EA Migrate Pro cloud VPS and trade from your phone. MT4 & MT5, 24/7 execution, news event trading and access plans from $39/month.",
      },
      { property: "og:title", content: "EA Migrate Pro — Mobile EA Hosting" },
      { property: "og:url", content: "https://eamigratepro.vercel.app/" },
      { property: "og:site_name", content: "EA Migrate Pro" },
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
      { property: "og:image", content: "/logo.png" },
      { property: "og:image:alt", content: "EA Migrate Pro logo" },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: "EA Migrate Pro — Mobile EA Hosting" },
      { name: "google-site-verification", content: "Esn1A0ZxxRa8u19Awb2qk0qvS6LLV6wKrP7iFBLN74A" },
    ],
  }),
  component: Home,
});

const WHATSAPP_URL = "https://wa.me/27704950612";
const WHATSAPP_CHANNEL_URL = "https://whatsapp.com/channel/0029Vb92cNM2v1IlcPk9HN3U";
const INSTAGRAM_URL = "https://instagram.com/";
const TIKTOK_URL = "https://tiktok.com/";

const why = [
  {
    icon: Cloud,
    title: "Cloud-Synced",
    body: "EA signals sync to all connected mobile clients in real-time.",
  },
  {
    icon: Zap,
    title: "Real-time SL/TP Sync",
    body: "Stop loss and take profit changes sync to all clients instantly.",
  },
  {
    icon: ShieldCheck,
    title: "Any Broker",
    body: "Works with every MT4/MT5 broker. No limitations.",
  },
  {
    icon: Copy,
    title: "No Duplicate Trades",
    body: "Smart deduplication keeps every client account perfectly aligned.",
  },
  {
    icon: Users,
    title: "Multi-client Support",
    body: "Host one bot and stream signals to unlimited mobile clients.",
  },
  {
    icon: Smartphone,
    title: "Mobile App",
    body: "Native iOS and Android apps so clients trade from anywhere.",
  },
];

const compareRows: { label: string; others: "check" | "cross" }[] = [
  { label: "Real-time signal sync", others: "cross" },
  { label: "SL/TP sync", others: "cross" },
  { label: "Any broker", others: "cross" },
  { label: "No duplicate trades", others: "cross" },
  { label: "Multi-client support", others: "check" },
  { label: "Mobile app", others: "cross" },
];

const faqs = [
  {
    q: "Which brokers are compatible?",
    a: "EA Migrate Pro supports MT4 and MT5 with any broker. Demo and cent accounts work too, so clients can test safely before going live.",
  },
  {
    q: "How does the EA connection work?",
    a: "Your mentor hosts the EA on EA Migrate Pro servers. You activate your licence key, connect your MT5 account, and the robot runs 24/7 — no VPS to rent and no need to keep a PC or phone on.",
  },
  {
    q: "Do SL/TP changes sync to client mobile apps?",
    a: "Yes. Stop loss and take profit changes sync to every connected client account in real time.",
  },
  {
    q: "How do clients access my EA?",
    a: "Clients open the EA Migrate Pro mobile app on iOS or Android, sign in, and follow the bot from any device.",
  },
  {
    q: "Is EA Migrate Pro a trading robot?",
    a: "No. EA Migrate Pro is a hosting platform. Your mentor builds the robot; EA Migrate Pro hosts and runs it around the clock.",
  },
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
      return "You can reach the EA Migrate Pro team any time:\n• Email: eamigratepro@gmail.com — we respond within 24 hours\n• WhatsApp: 070 495 0612 — real-time chat with support\n• The /support page has a full contact form too.";
    }

    if (
      text.includes("what is") ||
      text.includes("what's") ||
      text.includes("about") ||
      text.includes("platform") ||
      text.includes("ea migrate") ||
      text.includes("tell me")
    ) {
      return "EA Migrate Pro is a forex robot (EA) hosting platform for MT4 and MT5. Your mentor builds your Expert Advisor, hosts it 24/7 in the cloud, and issues you a licence key. You activate the key, connect your MT5 account, and the robot trades it — no VPS to rent, no coding, no keeping your PC on.";
    }

    if (
      text.includes("how") ||
      text.includes("work") ||
      text.includes("start") ||
      text.includes("step") ||
      text.includes("begin")
    ) {
      return "Getting started is 4 steps:\n1. Register on the signup page with your email — your portal is created instantly.\n2. Your mentor approves the portal and issues you a licence key (EMP-XXXX-XXXX-XXXX).\n3. Activate the key in the app and connect your MT5 account on the MetaTrader page.\n4. Turn the robot on — it trades 24/7 in the cloud, even with your phone off.";
    }

    if (
      text.includes("mt4") ||
      text.includes("mt5") ||
      text.includes("broker") ||
      text.includes("metatrader")
    ) {
      return "EA Migrate Pro supports MT4 and MT5 with any broker. Your account stays with your broker — the platform hosts the EA and sends trade instructions through a secure connection. Demo and cent accounts work too.";
    }

    if (text.includes("scan") || text.includes("chart") || text.includes("signal")) {
      return "The AI Scanner: upload or snap a chart, pick one of your EA's configured pairs, and get an instant signal setup — direction (BUY/SELL), lot size and max trades. One tap executes.";
    }

    if (
      text.includes("fundamental") ||
      text.includes("calendar") ||
      text.includes("news") ||
      text.includes("economic") ||
      text.includes("session")
    ) {
      return "The FUNDAMENTALS page shows this week's real economic calendar from ForexFactory: every event with time, currency, impact level, forecast and previous values. It also shows the four market sessions — Sydney, Tokyo, London and New York.";
    }

    if (
      text.includes("licen") ||
      text.includes("key") ||
      text.includes("activat") ||
      text.includes("emp-")
    ) {
      return "Licence keys look like EMP-XXXX-XXXX-XXXX and are issued by your mentor after your portal is approved. Activate one on the Activate page in the app. Each key is locked to a single trading account.";
    }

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
      return "Two access plans:\n\n• Monthly — ZAR 350 per month for up to 3 EAs, cancel anytime.\n• Lifetime — ZAR 500 once, unlimited EAs, every strategy mode, priority support and free future updates.\n\nAfter you pay, send your proof of payment to eamigratepro@gmail.com with your account email and which plan you chose.";
    }

    if (
      text.includes("safe") ||
      text.includes("secure") ||
      text.includes("password") ||
      text.includes("withdraw") ||
      text.includes("risk") ||
      text.includes("scam")
    ) {
      return "Your funds stay in YOUR broker account — the platform never withdraws and never holds your money. The hosted robot only sends trade instructions through an encrypted connection, and you can disconnect your MT5 account any time from the MetaTrader page.";
    }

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
      return "Your EA is hosted in the cloud 24/7 — no VPS to rent and no need to keep your phone or PC on. Your mentor builds the robot from your strategy, you activate it with your licence key, and it executes trades on your MT4/MT5 account around the clock.";
    }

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
      return "Open Settings in the app to make it yours: accent colours, interface themes, fonts, background animations, music, your own logo, and the Fundamentals calendar. Everything applies instantly and is saved on your device.";
    }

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
      return "Register with your email on the signup page and your portal is created instantly — it just needs a quick approval before your mentor issues keys. Already registered? Sign in with the same email on any device. Need help? Message WhatsApp (070 495 0612) or email eamigratepro@gmail.com.";
    }

    return "Here's what I know about EA Migrate Pro:\n• WHAT: forex EA hosting for MT4/MT5 — your mentor builds the robot, the cloud runs it 24/7\n• START: pick a plan → get your licence key → activate it → connect MT5 → robot on\n• AI SCANNER: upload a chart, get a signal setup, execute in one tap\n• FUNDAMENTALS: live economic calendar + market sessions\n• SAFETY: your funds stay at your broker; disconnect any time\n• CUSTOMISE: themes, colours, fonts, music and your own logo\nAsk me about any of these — or for support: eamigratepro@gmail.com / WhatsApp 070 495 0612.";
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
            <BrandLogo alt="EA Migrate Pro" className="size-10 rounded-full border-2 border-primary object-contain" />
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

/** Floating WhatsApp channel card pinned below the header (never over it). */
function WhatsAppChannelPopup({
  enabled,
  onClose,
}: {
  enabled: boolean;
  onClose: () => void;
}) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (enabled) setVisible(true);
  }, [enabled]);

  if (!visible) return null;

  const dismiss = () => {
    setVisible(false);
    onClose();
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
              Stay ahead. Get the latest EA Migrate Pro updates.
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

/** Code-built robot avatar for the phone mockups (accent colours come from CSS vars). */
function RobotAvatar({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 120 120" className={className} role="img" aria-label="Robot avatar">
      <circle cx="60" cy="60" r="58" fill="var(--phone-accent)" opacity="0.85" />
      <circle cx="60" cy="60" r="50" fill="var(--background)" />
      <path d="M28 112c2-16 15-24 32-24s30 8 32 24Z" fill="var(--phone-accent)" />
      <rect x="36" y="40" width="48" height="40" rx="13" fill="var(--phone-accent)" />
      <rect x="29" y="52" width="8" height="16" rx="4" fill="var(--phone-accent-2)" />
      <rect x="83" y="52" width="8" height="16" rx="4" fill="var(--phone-accent-2)" />
      <rect x="58.5" y="28" width="3" height="12" rx="1.5" fill="var(--phone-accent-2)" />
      <circle cx="60" cy="26" r="4.5" fill="var(--phone-accent-2)" />
      <rect x="43" y="48" width="34" height="15" rx="7.5" fill="var(--background)" />
      <circle cx="52" cy="55.5" r="3.2" fill="var(--phone-accent-2)" />
      <circle cx="68" cy="55.5" r="3.2" fill="var(--phone-accent-2)" />
      <rect x="51" y="68" width="18" height="4" rx="2" fill="var(--background)" />
    </svg>
  );
}

/** Shared bottom nav inside both phone mockups. */
function PhoneNav() {
  return (
    <div className="mt-4 flex items-center justify-around border-t border-border/70 pt-3 text-[8px] font-bold tracking-widest text-muted-foreground">
      <span className="flex flex-col items-center gap-1">
        <BarChart3 className="size-4" />
        METATRADER
      </span>
      <span className="flex flex-col items-center gap-1 text-[var(--phone-accent)]">
        <HomeIcon className="size-4" />
        HOME
      </span>
      <span className="flex flex-col items-center gap-1">
        <Settings className="size-4" />
        SETTINGS
      </span>
    </div>
  );
}

function Home() {
  const [installResult, setInstallResult] = useState<string | null>(null);
  const [lifetimeClosed, setLifetimeClosed] = useState(
    () => Date.now() >= LIFETIME_DEADLINE_MS,
  );
  const [whatsappClosed, setWhatsappClosed] = useState(false);
  useSiteTheme();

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
      className="landing-black min-h-screen w-full max-w-[100vw] overflow-x-hidden bg-background text-foreground"
    >
      <SiteHeader />

      {/* Landing-only motion: continuous slow float after each entrance. */}
      <style>{`
        @keyframes landingFloatB { 0%, 100% { transform: translate3d(0, 0, 0); } 50% { transform: translate3d(0, -7px, 0); } }
        @keyframes landingFloatC { 0%, 100% { transform: translate3d(0, 0, 0); } 50% { transform: translate3d(0, -9px, 0); } }
        .landing-float-route { animation: landingFloatB 5.6s ease-in-out infinite; animation-delay: -1.6s; will-change: transform; }
        .landing-float-wa { animation: landingFloatC 6s ease-in-out infinite; animation-delay: -0.9s; will-change: transform; }
        .landing-wa { --wa-green: #25d366; --wa-green-ink: #062b14; --wa-ink: #ffffff; }
        .landing-phone-purple {
          --phone-accent: color-mix(in srgb, var(--primary) 60%, var(--destructive));
          --phone-accent-2: var(--site-cyan);
        }
        .landing-phone-cyan {
          --phone-accent: var(--site-cyan);
          --phone-accent-2: color-mix(in srgb, var(--destructive) 55%, var(--primary) 45%);
        }
        .landing-phone-glow { box-shadow: 0 0 70px -10px var(--phone-accent); }

        /* Pure-black landing look — scoped to .landing-black only, so the app,
           dashboard and admin keep their own tokens. */
        .landing-black {
          --background: #000000;
          --foreground: #ffffff;
          --card: #0a0a0a;
          --card-foreground: #ffffff;
          --popover: #0a0a0a;
          --popover-foreground: #ffffff;
          --secondary: #0a0a0a;
          --secondary-foreground: #ffffff;
          --muted: #0a0a0a;
          --muted-foreground: #9ca3af;
          --accent: #111111;
          --accent-foreground: #22c55e;
          --primary: #22c55e;
          --primary-foreground: #000000;
          --destructive: #ef4444;
          --destructive-foreground: #ffffff;
          --border: #1f1f1f;
          --input: #1f1f1f;
          --ring: #22c55e;
          --color-background: #000000;
          --color-foreground: #ffffff;
          --color-card: #0a0a0a;
          --color-border: #1f1f1f;
          --color-primary: #22c55e;
          --color-primary-foreground: #000000;
          --color-muted-foreground: #9ca3af;
          --site-cyan: #22d3ee;
          --site-footer: #000000;
          --site-glow-cta: none;
          --site-glow-card: none;
          --site-glow-chip: none;
          --glow: none;
          --glow-soft: none;
          --text-glow: none;
          --gradient-hero: none;
          --gradient-section: none;
          --gradient-cta: linear-gradient(100deg, #ffffff, #ffffff);
          --gradient-cta-hover: linear-gradient(100deg, #e5e7eb, #e5e7eb);
          --surface-panel: #0a0a0a;
          --site-shadow-float: 0 10px 30px rgba(0, 0, 0, 0.55);
        }
        /* Keep the two phone showcases purple and cyan/pink on the black page. */
        .landing-black .landing-phone-purple { --phone-accent: #a855f7; --phone-accent-2: #22d3ee; }
        .landing-black .landing-phone-cyan { --phone-accent: #22d3ee; --phone-accent-2: #ec4899; }

        @media (prefers-reduced-motion: reduce) {
          .landing-float-route, .landing-float-wa { animation: none; }
        }
      `}</style>

      <WhatsAppChannelPopup
        enabled={lifetimeClosed}
        onClose={() => setWhatsappClosed(true)}
      />

      <main>
        {/* ── HERO ──────────────────────────────────────────────────── */}
        <section className="relative overflow-hidden">
          <div className="relative mx-auto max-w-3xl px-5 pt-10 pb-12 text-center sm:pt-14">
            <motion.span
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.45, ease: "easeOut" }}
              className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-4 py-1.5 text-xs font-semibold text-muted-foreground"
            >
              <span className="size-2 rounded-full bg-emerald-400" />
              Best Mobile EA Hosting Platform
            </motion.span>

            <motion.h1
              initial={{ opacity: 0, y: 22 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.55, delay: 0.06, ease: [0.22, 1, 0.36, 1] }}
              className="mt-6 text-[2.35rem] leading-[1.02] font-black tracking-tight text-foreground sm:text-6xl"
            >
              Host Your PC Bot as
              <br />
              <span className="text-primary [text-shadow:var(--text-glow)]">Mobile EA</span>
            </motion.h1>

            <motion.p
              initial={{ opacity: 0, y: 22 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.55, delay: 0.12, ease: [0.22, 1, 0.36, 1] }}
              className="mx-auto mt-5 max-w-xl text-[15px] leading-relaxed text-muted-foreground sm:text-lg"
            >
              Host your PC bot, clients access as mobile EA. Your bot trades, clients copy
              from their phones.{" "}
              <span className="font-semibold text-foreground">
                No VPS needed for clients. Any broker.
              </span>
            </motion.p>

            <motion.div
              initial={{ opacity: 0, y: 22 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.55, delay: 0.18, ease: [0.22, 1, 0.36, 1] }}
              className="mx-auto mt-7 flex w-full max-w-sm flex-col gap-3"
            >
              <Link
                to="/signup"
                className="site-cta flex h-14 w-full items-center justify-center gap-2 rounded-full text-base font-bold active:scale-[0.99]"
              >
                Become a Mentor <ArrowRight className="size-5" />
              </Link>

              <button
                type="button"
                onClick={() => void handleAndroidDownload()}
                className="flex h-14 w-full items-center justify-center gap-2 rounded-full border border-border bg-background text-base font-bold text-foreground transition hover:bg-secondary active:scale-[0.99]"
              >
                <Smartphone className="size-5" /> Download Android
              </button>

              <a
                href="/app"
                className="flex h-14 w-full items-center justify-center gap-2 rounded-full border border-border bg-background text-base font-bold text-foreground transition hover:bg-secondary active:scale-[0.99]"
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
              className="mt-5 flex flex-wrap items-center justify-center gap-2.5"
            >
              <a
                href={INSTAGRAM_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-11 items-center gap-2 rounded-full border border-primary/40 bg-primary/5 px-4 text-sm font-semibold text-primary transition hover:bg-primary/10"
              >
                <Instagram className="size-4" /> Instagram <ArrowRight className="size-4" />
              </a>
              <a
                href={TIKTOK_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-11 items-center gap-2 rounded-full border border-border bg-card px-4 text-sm font-semibold text-foreground transition hover:bg-secondary"
              >
                <Music2 className="size-4" /> TikTok <ArrowRight className="size-4" />
              </a>
            </motion.div>
          </div>
        </section>

        {/* ── BOT SHOWCASE 1 — EA Migrate AI Pro ──────────────────────── */}
        <section className="relative mx-auto max-w-5xl px-5 pb-16">
          <div className="relative mx-auto w-full max-w-[320px]">
            {/* Your Automation Route — floating over the phone edge */}
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.5, delay: 0.3, ease: [0.22, 1, 0.36, 1] }}
              className="relative z-20 -mb-5 w-[92%] sm:w-[88%] lg:absolute lg:top-[129px] lg:-left-[250px] lg:mb-0 lg:w-[270px]"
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

            {/* Purple-glow phone */}
            <motion.div
              initial={{ opacity: 0, y: 28 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true, margin: "-60px" }}
              transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
              className="relative z-10 flex justify-center"
            >
              <div className="landing-phone-purple landing-phone-glow relative w-[264px] shrink-0 rotate-[-5deg] rounded-[2.6rem] border border-border bg-card p-2.5 sm:w-[300px]">
                <div className="relative overflow-hidden rounded-[2.1rem] bg-background px-4 pt-8 pb-4">
                  <div
                    aria-hidden
                    className="absolute top-3 left-1/2 h-1.5 w-16 -translate-x-1/2 rounded-full bg-muted-foreground/30"
                  />
                  <div className="flex justify-center">
                    <div
                      className="rounded-full p-1"
                      style={{ boxShadow: "0 0 24px var(--phone-accent)" }}
                    >
                      <RobotAvatar className="size-24 rounded-full sm:size-28" />
                    </div>
                  </div>
                  <p className="mt-3 text-center text-base font-black tracking-tight text-foreground">
                    EA Migrate AI Pro
                  </p>
                  <p className="mt-0.5 text-center text-xs text-muted-foreground">Let's make money</p>

                  {/* Pairs / Stop / Info control bar */}
                  <div className="mt-4 flex items-center justify-between rounded-full border border-border bg-card px-4 py-2.5">
                    <span className="flex flex-col items-center gap-1 text-[9px] font-bold tracking-widest text-muted-foreground">
                      <BarChart3 className="size-4 text-[var(--phone-accent)]" />
                      PAIRS
                    </span>
                    <span
                      className="flex size-10 items-center justify-center rounded-full bg-[var(--phone-accent)] text-background"
                      style={{ boxShadow: "0 0 18px var(--phone-accent)" }}
                    >
                      <Square className="size-4 fill-current" />
                    </span>
                    <span className="flex flex-col items-center gap-1 text-[9px] font-bold tracking-widest text-muted-foreground">
                      <Info className="size-4 text-[var(--phone-accent)]" />
                      INFO
                    </span>
                  </div>

                  <p className="mt-3 text-center text-[10px] font-semibold text-muted-foreground">
                    Powered by{" "}
                    <span className="text-[var(--phone-accent)]">EA Migrate Pro</span>
                  </p>

                  {/* Robot fleet */}
                  <div className="mt-5 flex items-center justify-between text-[9px] font-bold tracking-[0.16em] text-muted-foreground">
                    <span>ROBOT FLEET</span>
                    <span>1 ACTIVE</span>
                  </div>
                  <div className="mt-2 flex items-center gap-2 rounded-2xl border border-border bg-card p-2">
                    <RobotAvatar className="size-8 shrink-0 rounded-full" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[11px] font-bold text-foreground">
                        EA Migrate AI Pro
                      </p>
                      <p className="text-[9px] text-muted-foreground">Lifetime</p>
                    </div>
                    <span className="rounded-full border border-[var(--phone-accent)] px-2 py-0.5 text-[8px] font-bold text-[var(--phone-accent)]">
                      SELECT
                    </span>
                    <span className="size-2 rounded-full bg-emerald-400" />
                  </div>

                  <PhoneNav />
                </div>
              </div>
            </motion.div>
          </div>

          <div className="mt-8 text-center">
            <h2 className="text-2xl font-black tracking-tight text-foreground sm:text-3xl">
              EA Migrate AI Pro
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">Let's make money</p>
            <span className="mt-3 inline-flex rounded-full border border-border bg-card px-4 py-1.5 text-xs font-semibold text-muted-foreground">
              Powered by EA Migrate Pro
            </span>
          </div>
        </section>

        {/* ── BOT SHOWCASE 2 — Apex Sniper Pro V6+ ────────────────────── */}
        <section className="relative mx-auto max-w-3xl px-5 pb-16">
          <motion.div
            initial={{ opacity: 0, y: 28 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-60px" }}
            transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
            className="flex justify-center"
          >
            <div className="landing-phone-cyan landing-phone-glow relative w-[264px] shrink-0 rotate-[5deg] rounded-[2.6rem] border border-border bg-card p-2.5 sm:w-[300px]">
              <div className="relative overflow-hidden rounded-[2.1rem] bg-background px-4 pt-8 pb-4">
                <div
                  aria-hidden
                  className="absolute top-3 left-1/2 h-1.5 w-16 -translate-x-1/2 rounded-full bg-muted-foreground/30"
                />
                <p className="mt-2 text-center text-xs font-bold tracking-[0.18em] text-muted-foreground">
                  APEX SNIPER
                </p>
                <p className="mt-1 text-center text-lg font-black tracking-tight text-foreground">
                  Apex Sniper Pro V6+
                </p>
                <p className="mt-0.5 text-center text-xs text-muted-foreground">Lifetime</p>

                {/* Launch / Symbols / AI Scanner */}
                <div className="mt-4 grid grid-cols-3 gap-2">
                  <span className="flex flex-col items-center gap-1 rounded-2xl border border-border bg-card px-2 py-3 text-[9px] font-bold text-foreground">
                    <Play className="size-4 text-[var(--phone-accent)]" />
                    LAUNCH
                  </span>
                  <span className="flex flex-col items-center gap-1 rounded-2xl border border-border bg-card px-2 py-3 text-[9px] font-bold text-foreground">
                    <BarChart3 className="size-4 text-[var(--phone-accent)]" />
                    SYMBOLS
                  </span>
                  <span className="flex flex-col items-center gap-1 rounded-2xl border border-border bg-card px-2 py-3 text-[9px] font-bold text-foreground">
                    <ScanSearch className="size-4 text-[var(--phone-accent)]" />
                    AI SCANNER
                  </span>
                </div>

                {/* Robots list card */}
                <div className="mt-4 space-y-2 rounded-2xl border border-border bg-card p-2.5">
                  <div className="flex items-center gap-2">
                    <RobotAvatar className="size-8 shrink-0 rounded-full" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[11px] font-bold text-foreground">
                        Apex Sniper Pro V6+
                      </p>
                      <p className="text-[9px] text-muted-foreground">Lifetime</p>
                    </div>
                    <span className="size-2 rounded-full bg-emerald-400" />
                  </div>
                  <div className="flex items-center gap-2">
                    <RobotAvatar className="size-8 shrink-0 rounded-full" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[11px] font-bold text-foreground">
                        EA Migrate AI Pro
                      </p>
                      <p className="text-[9px] text-muted-foreground">Lifetime</p>
                    </div>
                    <span className="size-2 rounded-full bg-muted-foreground/50" />
                  </div>
                </div>

                <button
                  type="button"
                  className="mt-2 w-full rounded-full border border-dashed border-[var(--phone-accent)] py-2 text-[10px] font-bold text-[var(--phone-accent)]"
                >
                  + new bot
                </button>

                <PhoneNav />
              </div>
            </div>
          </motion.div>

          <div className="mt-8 text-center">
            <h2 className="text-2xl font-black tracking-tight text-foreground sm:text-3xl">
              Apex Sniper Pro V6+
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">Lifetime</p>
            <span className="mt-3 inline-flex rounded-full border border-border bg-card px-4 py-1.5 text-xs font-semibold text-muted-foreground">
              Powered by EA Migrate Pro
            </span>
          </div>
        </section>

        {/* ── WHY CHOOSE ────────────────────────────────────────────── */}
        <section id="how" className="mx-auto max-w-4xl scroll-mt-20 px-5 py-14">
          <h2 className="text-center text-3xl font-black tracking-tight text-foreground sm:text-4xl">
            Why choose <span className="text-primary">EA Migrate Pro</span>?
          </h2>
          <p className="mx-auto mt-3 max-w-lg text-center text-sm text-muted-foreground sm:text-base">
            Convert your desktop EA to mobile with real-time SL/TP sync.
          </p>

          <div className="mt-10 grid gap-5 sm:grid-cols-2">
            {why.map((item, index) => (
              <motion.article
                key={item.title}
                initial={{ opacity: 0, y: 22 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, margin: "-50px" }}
                transition={{ duration: 0.45, delay: (index % 2) * 0.06, ease: [0.22, 1, 0.36, 1] }}
                className="panel flex items-start gap-4 p-5"
              >
                <span className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary ring-1 ring-primary/25">
                  <item.icon className="size-6" strokeWidth={1.6} />
                </span>
                <div className="min-w-0">
                  <h3 className="text-base font-bold text-foreground sm:text-lg">{item.title}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                    {item.body}
                  </p>
                </div>
              </motion.article>
            ))}
          </div>
        </section>

        {/* ── COMPARISON TABLE ──────────────────────────────────────── */}
        <section className="mx-auto max-w-2xl px-5 py-14">
          <h2 className="text-center text-3xl font-black tracking-tight text-foreground sm:text-4xl">
            EA Migrate Pro vs Others
          </h2>
          <p className="mx-auto mt-3 max-w-md text-center text-sm text-muted-foreground sm:text-base">
            See what makes us different
          </p>

          <motion.div
            initial={{ opacity: 0, y: 22 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-50px" }}
            transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }}
            className="panel mt-8 overflow-hidden"
          >
            <div className="grid grid-cols-[1.5fr_1fr_1fr] items-center gap-2 border-b border-border/60 px-4 py-4 text-sm font-bold sm:px-6">
              <span className="text-foreground">Feature</span>
              <span className="text-center text-primary">EA Migrate Pro</span>
              <span className="text-center text-muted-foreground">Others</span>
            </div>
            {compareRows.map((row) => (
              <div
                key={row.label}
                className="grid grid-cols-[1.5fr_1fr_1fr] items-center gap-2 border-b border-border/60 px-4 py-4 last:border-b-0 sm:px-6"
              >
                <span className="text-sm font-semibold text-foreground sm:text-base">
                  {row.label}
                </span>
                <Check className="mx-auto size-5 text-emerald-400" strokeWidth={3} />
                {row.others === "check" ? (
                  <Check
                    className="mx-auto size-5 text-muted-foreground"
                    strokeWidth={3}
                    aria-label="Supported"
                  />
                ) : (
                  <X className="mx-auto size-5 text-destructive" strokeWidth={3} aria-label="Not supported" />
                )}
              </div>
            ))}
          </motion.div>
        </section>

        {/* ── FAQ ───────────────────────────────────────────────────── */}
        <section className="mx-auto max-w-2xl px-5 py-14">
          <h2 className="text-center text-3xl font-black tracking-tight text-foreground sm:text-4xl">
            Frequently Asked Questions
          </h2>
          <p className="mx-auto mt-3 max-w-md text-center text-sm text-muted-foreground sm:text-base">
            Everything you need to know
          </p>

          <div className="panel mt-8 px-5 sm:px-6">
            <Accordion type="single" collapsible>
              {faqs.map((item, index) => (
                <AccordionItem
                  key={item.q}
                  value={`faq-${index}`}
                  className="border-border/60 last:border-b-0"
                >
                  <AccordionTrigger className="py-5 text-left text-[15px] font-bold text-foreground hover:no-underline sm:text-base">
                    {item.q}
                  </AccordionTrigger>
                  <AccordionContent className="pb-5 text-sm leading-relaxed text-muted-foreground">
                    {item.a}
                  </AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>
          </div>
        </section>

        {/* ── READY TO GET STARTED ──────────────────────────────────── */}
        <section className="mx-auto max-w-2xl px-5 pb-16">
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-50px" }}
            transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }}
            className="panel p-8 text-center sm:p-10"
          >
            <h2 className="text-3xl font-black tracking-tight text-foreground sm:text-4xl">
              Ready to get started?
            </h2>
            <p className="mx-auto mt-4 max-w-md text-sm leading-relaxed text-muted-foreground sm:text-base">
              Join mentors who use EA Migrate Pro to bring their EAs to mobile.
            </p>

            <Link
              to="/signup"
              className="site-cta mx-auto mt-7 flex h-14 w-full max-w-xs items-center justify-center gap-2 rounded-full text-base font-bold active:scale-[0.99]"
            >
              Become a Mentor <ArrowRight className="size-5" />
            </Link>

            <div aria-hidden className="mx-auto my-7 h-px w-full max-w-sm bg-border/70" />

            <p className="text-sm text-muted-foreground">Join our community</p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
              <a
                href={INSTAGRAM_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-5 text-sm font-bold text-primary-foreground transition-[filter] hover:brightness-110"
              >
                <Instagram className="size-4" /> Instagram
              </a>
              <a
                href={TIKTOK_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-11 items-center gap-2 rounded-full border border-border bg-card px-5 text-sm font-bold text-foreground transition hover:bg-secondary"
              >
                <Music2 className="size-4" /> TikTok
              </a>
            </div>
          </motion.div>
        </section>
      </main>

      {/* ── FOOTER ─────────────────────────────────────────────────── */}
      <footer className="border-t border-border/60 bg-[var(--site-footer)]">
        <div className="mx-auto w-full max-w-6xl px-5 py-12">
          <div className="grid gap-10 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <div className="flex items-center gap-2.5">
                <BrandLogo alt="EA Migrate Pro" className="size-9 object-contain" />
                <span className="text-base font-black tracking-tight text-foreground">
                  EA Migrate <span className="text-primary">Pro</span>
                </span>
              </div>
              <p className="mt-4 max-w-xs text-sm leading-relaxed text-muted-foreground">
                Automated AI trading solutions for modern traders.
              </p>
            </div>

            <div>
              <h3 className="text-sm font-bold text-foreground">Product</h3>
              <ul className="mt-4 space-y-3 text-sm text-muted-foreground">
                <li>
                  <a href="#how" className="transition hover:text-primary">
                    Features
                  </a>
                </li>
                <li>
                  <Link to="/dashboard" className="transition hover:text-primary">
                    Dashboard
                  </Link>
                </li>
              </ul>
            </div>

            <div>
              <h3 className="text-sm font-bold text-foreground">Company</h3>
              <ul className="mt-4 space-y-3 text-sm text-muted-foreground">
                <li>
                  <Link to="/support" className="transition hover:text-primary">
                    About
                  </Link>
                </li>
                <li>
                  <Link to="/support" className="transition hover:text-primary">
                    Contact
                  </Link>
                </li>
              </ul>
            </div>

            <div>
              <h3 className="text-sm font-bold text-foreground">Legal</h3>
              <ul className="mt-4 space-y-3 text-sm text-muted-foreground">
                <li>
                  <a href="#legal" className="transition hover:text-primary">
                    Terms of Service
                  </a>
                </li>
                <li>
                  <a href="#legal" className="transition hover:text-primary">
                    Privacy Policy
                  </a>
                </li>
              </ul>
            </div>
          </div>

          <div className="mt-10 flex flex-col items-center justify-between gap-3 border-t border-border/60 pt-6 text-sm text-muted-foreground sm:flex-row">
            <p>© 2027 EA Migrate Pro. All rights reserved.</p>
            <div className="flex flex-wrap items-center justify-center gap-4">
              <Link to="/app/login" className="transition hover:text-primary">
                Mentor Sign In
              </Link>
              <a
                href={WHATSAPP_URL}
                target="_blank"
                rel="noreferrer"
                className="transition hover:text-primary"
              >
                WhatsApp 070 495 0612
              </a>
            </div>
          </div>
        </div>
      </footer>

      {/* Floating WhatsApp contact — the always-on support line. */}
      <a
        href={WHATSAPP_CHANNEL_URL}
        target="_blank"
        rel="noreferrer"
        aria-label="Join the EA Migrate Pro WhatsApp Channel"
        className="fixed bottom-5 left-4 z-[9998] flex size-14 items-center justify-center rounded-full bg-primary text-primary-foreground"
      >
        <MessageCircle className="size-7 fill-current" />
      </a>

      <LandingChatbot />
      <LifetimePromoPopup onClosed={() => setLifetimeClosed(true)} />
      {whatsappClosed ? <BrokerPromoPopup /> : null}
    </div>
  );
}
