import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { PictureInPicture2 } from "lucide-react";
import { useAppState } from "@/lib/app-store";
import { callNative, hasNativeBridge, queryNative, toNativeImage } from "@/lib/native-bridge";
import { notifyExecutionResult } from "@/lib/bot-notify";
import {
  BOT_LOG_EVENT,
  BOT_MESSAGES,
  TerminalQueue,
  isNearBottom,
  lineForExecutionResult,
  scrollAfterAppend,
  type BotLogKind,
  type BotLogLine,
  type TerminalVisibleLine,
} from "@/lib/bot-terminal";

/** Clamp a coordinate so the button can never be dragged off-screen. */
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/**
 * Floating bot companion — visible ONLY while the robot is running.
 *
 * - START pressed  → button appears and the popup opens in "ready" state.
 * - STOP pressed   → popup closes and the floating button disappears.
 * - Tapping the button toggles the popup manually while running.
 * - Scanner Execute streams REAL execution lines into the popup via the
 *   `eamp:bot-log` and `eamp:execution-result` buses, even when the robot is
 *   idle.
 *
 * The log panel is a live terminal: every line comes from a real app/bridge
 * event (no scripted placeholder text), the newest line types out one character
 * at a time with a blinking block cursor, and the panel follows the newest
 * line unless the user scrolls up.
 */

declare global {
  interface Window {
    /** Kept for compatibility: no-op — popup state is driven by the app store. */
    showBotStarted?: (name?: string, status?: "started" | "stopped") => void;
    /** Open the popup and stream execution logs for a scanned pair. */
    triggerExecutionToast?: (name?: string, image?: string, pairData?: { symbol: string; lot_size: string | number; max_trades: number; direction?: string; stopLoss?: string | number; takeProfit?: string | number }) => void;
    closeExecutionToast?: () => void;
  }
}

/** The colour class for each line kind — theme tokens only. */
function kindClass(kind: BotLogKind): string {
  if (kind === "ok") return "text-primary";
  if (kind === "warn") return "text-accent-foreground";
  if (kind === "error") return "text-destructive";
  return "text-foreground/90";
}

/** Read one live theme token from the document — never a hardcoded colour. */
function cssColor(name: string, fallbackToken?: string): string {
  if (typeof window === "undefined" || typeof document === "undefined") return "";
  const read = (token: string) => getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  const value = read(name);
  if (value) return value;
  return fallbackToken ? read(fallbackToken) : "";
}

export function DraggableBotPopup() {
  const app = useAppState();
  const robot = app.robots.find((candidate) => candidate.id === app.activeRobotId) ?? app.robots[0];
  const running = robot?.running ?? false;
  // THE EA NAME ONLY — every place that shows this name shows exactly what the
  // robot is called.
  const eaName = robot?.name ?? "My EA";
  const eaComment = eaName;
  const eaImage = robot?.image || "/logo.png";
  // INSIDE THE ANDROID APP the NATIVE chat-head bubble is THE popup — it
  // floats over MetaTrader and expands in place when tapped. Rendering the
  // web popup as well showed TWO popups on START. Only a plain browser
  // (no native bridge) renders the web popup.
  const nativeApp = hasNativeBridge();

  const [open, setOpen] = useState(false);
  const [state, setState] = useState<"ready" | "executed">("ready");
  const [lines, setLines] = useState<TerminalVisibleLine[]>([]);
  const [reducedMotion, setReducedMotion] = useState(false);
  const prevRunning = useRef(running);

  // The terminal queue: lines are queued as events arrive; typing never blocks
  // the trading path. The same visible lines feed the web popup, the native
  // bubble and the PiP canvas.
  const queueRef = useRef<TerminalQueue | null>(null);
  if (queueRef.current === null) queueRef.current = new TerminalQueue();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);
  const recentRef = useRef<string[]>([]);

  const active = running || state === "executed";

  // ── Picture-in-Picture: the popup rendered to a canvas → video stream.
  // Android PiP floats ABOVE every other app (MetaTrader included), so the
  // bot log keeps “moving with” the trader after they leave the browser.
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const imgCache = useRef<{ src: string; img: HTMLImageElement } | null>(null);
  const pipData = useRef({ eaName, eaImage, lines, active });
  pipData.current = { eaName, eaImage, lines, active };

  const drawPip = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const W = canvas.width;
    const H = canvas.height;
    const { eaName: name, eaImage: image, lines: currentLines, active: isActive } = pipData.current;

    // Every colour is read from the live CSS variables at draw time.
    const background = cssColor("--background", "--card");
    const card = cssColor("--card", "--background");
    const foreground = cssColor("--foreground", "--card-foreground");
    const muted = cssColor("--muted-foreground", "--foreground");
    const primary = cssColor("--primary", "--accent-foreground");
    const accentForeground = cssColor("--accent-foreground", "--primary");
    const destructive = cssColor("--destructive", "--foreground");
    const border = cssColor("--border", "--muted");
    const kindColor = (kind: BotLogKind): string => {
      if (kind === "ok") return primary;
      if (kind === "warn") return accentForeground;
      if (kind === "error") return destructive;
      return foreground;
    };

    ctx.fillStyle = background;
    ctx.fillRect(0, 0, W, H);

    // EA image header (cover-fit) — only when the cached image is ready.
    const headerH = 180;
    const paint = (img: HTMLImageElement) => {
      const scale = Math.max(W / img.width, headerH / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      ctx.drawImage(img, (W - w) / 2, (headerH - h) / 2, w, h);
      const grad = ctx.createLinearGradient(0, headerH * 0.35, 0, headerH);
      grad.addColorStop(0, "transparent");
      grad.addColorStop(1, background);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, headerH);
      ctx.font = "800 20px system-ui, sans-serif";
      ctx.fillStyle = foreground;
      ctx.fillText(name.slice(0, 24), 16, headerH - 34);
      ctx.beginPath();
      ctx.arc(22, headerH - 12, 5, 0, Math.PI * 2);
      ctx.fillStyle = isActive ? primary : muted;
      ctx.fill();
      ctx.font = "700 11px system-ui, sans-serif";
      ctx.fillStyle = isActive ? primary : muted;
      ctx.fillText(isActive ? "RUNNING" : "STOPPED", 34, headerH - 8);
    };
    const cached = imgCache.current;
    if (cached && cached.src === image && cached.img.complete && cached.img.naturalWidth > 0) {
      paint(cached.img);
    } else {
      const img = new Image();
      img.onload = () => drawPip();
      img.src = image;
      imgCache.current = { src: image, img };
    }

    // Terminal panel: header row + lines, newest at the bottom.
    ctx.fillStyle = card;
    ctx.fillRect(0, headerH, W, H - headerH);
    ctx.fillStyle = border;
    ctx.fillRect(0, headerH + 28, W, 1);
    ctx.font = "700 10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillStyle = muted;
    ctx.fillText(BOT_MESSAGES.terminalTitle(), 14, headerH + 19);
    ctx.textAlign = "right";
    ctx.fillStyle = isActive ? primary : muted;
    ctx.fillText(isActive ? "RUNNING" : "STOPPED", W - 14, headerH + 19);
    ctx.textAlign = "left";

    ctx.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace";
    const visible = currentLines.slice(-5);
    const lineHeight = 22;
    const startY = H - 14 - (Math.max(1, visible.length) - 1) * lineHeight;
    if (visible.length === 0) {
      ctx.fillStyle = muted;
      ctx.fillText(">", 14, startY);
    }
    visible.forEach((line, index) => {
      const y = startY + index * lineHeight;
      ctx.fillStyle = muted;
      ctx.fillText(">", 14, y);
      ctx.fillStyle = kindColor(line.kind);
      ctx.fillText(line.text.slice(0, 40), 26, y);
    });
  }, []);

  // Stream the canvas into the (hidden, muted) video so Chrome can PiP it.
  useEffect(() => {
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video || typeof canvas.captureStream !== "function") return;
    let stream: MediaStream | null = null;
    try {
      stream = canvas.captureStream(2);
    } catch {
      return;
    }
    video.srcObject = stream;
    void video.play().catch(() => {});
    return () => {
      if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
      stream?.getTracks().forEach((track) => track.stop());
      video.srcObject = null;
    };
  }, []);

  // Redraw on every log/state change plus a 1s heartbeat.
  useEffect(() => {
    drawPip();
    const id = window.setInterval(drawPip, 1000);
    return () => window.clearInterval(id);
  }, [drawPip, lines, active, eaName, eaImage]);

  /**
   * Enter PiP. Inside the Android app this calls the NATIVE bridge (window
   * floats above every app, MetaTrader included); in a browser it uses the
   * video-stream API. Must be triggered by a user gesture.
   */
  const enterPip = async () => {
    // Resolve the native bridge FRESH at call time — a cached reference can
    // be a stale injected object that throws on invocation (Android WebView
    // recreates the bridge when the activity is rebuilt).
    if (queryNative("canPip") === true) {
      callNative("enterPip");
      toast.success("Floating over apps — open MetaTrader, the bot stays on top.");
      return;
    }
    const video = videoRef.current;
    if (!video || typeof video.requestPictureInPicture !== "function") {
      toast.error("Floating over apps needs Android Chrome — the popup stays in-app here.");
      return;
    }
    try {
      await video.play();
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        return;
      }
      await video.requestPictureInPicture();
      toast.success("Floating over apps — open MetaTrader, the bot stays on top.");
    } catch {
      toast.error("Picture-in-Picture was blocked — try again or keep the app open.");
    }
  };

  // Inside the Android app: while a bot runs, show the NATIVE chat-head
  // bubble (round avatar floating above every app — MetaTrader included).
  // Stopping the bot removes it. The popup's float button stays for PiP.
  // All bridge calls resolve window.EAMigrate FRESH and swallow stale-bridge
  // throws ("non-injected object") — see src/lib/native-bridge.ts.
  //
  // "GOES WITH ME ANYWHERE": this component is mounted on EVERY app page.
  // A route change used to unmount it and the cleanup below hid the native
  // bubble — so navigating to Fundamentals/Admin/pairs erased the floating
  // bot. The cleanup-hide is GONE: the bubble is hidden only when the bot
  // actually stops, or when the page itself closes (pagehide = app closed,
  // not an in-app navigation).
  useEffect(() => {
    const release = () => callNative("hideBubble");
    window.addEventListener("pagehide", release);
    return () => window.removeEventListener("pagehide", release);
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (running || open) {
      // "Display over other apps" denied → the native bubble can NEVER float
      // over MetaTrader. Ask once per session: one tap opens the Android
      // settings screen for this exact app (wrapper v1.4+), the user flips
      // the switch, comes back — the next START shows the bubble natively.
      if (queryNative("canOverlay") === false) {
        if (!sessionStorage.getItem("eamp.overlay.asked")) {
          sessionStorage.setItem("eamp.overlay.asked", "1");
          toast.info("The bot needs permission to float over other apps", {
            description: "Allow \"Display over other apps\" for EA Migrate — then start the bot again.",
            duration: 12000,
            action: {
              label: "Allow",
              onClick: () => callNative("requestOverlayPermission"),
            },
          });
        }
      } else {
        // Re-show on every remount (page navigation) — the native service
        // keeps the existing bubble if it is already up, so this is cheap
        // and guarantees the bubble follows the user across pages. The EA
        // NAME rides along so the native expansion shows the real robot.
        // The picture is normalised first: the native decoder cannot resolve
        // a site-relative "/logo.png" or a blob: URL, and silently drew the
        // app icon instead of the bot.
        void toNativeImage(eaImage).then((source) => {
          if (!cancelled) callNative("showBubble", source, eaName);
        });
      }
    } else {
      callNative("hideBubble");
    }
    // A picture conversion still in flight when the bot stops must not raise
    // a bubble behind the user's back.
    return () => {
      cancelled = true;
    };
  }, [running, open, eaImage, eaName]);

  // Auto-PiP stays as the browser fallback when overlays are unavailable.
  // setAutoPip is the call that crashed the dashboard when the Android
  // activity was recreated — it now runs inside the safe bridge wrapper, so
  // a stale bridge is a no-op instead of an uncaught exception.
  useEffect(() => {
    const overlayDenied = queryNative("canOverlay") === false;
    callNative("setAutoPip", running && open && overlayDenied);
    return () => {
      callNative("setAutoPip", false);
    };
  }, [running, open]);

  // Draggable position — fixed coordinates from the viewport, default bottom-right.
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const btnRef = useRef<HTMLDivElement | null>(null);
  const dragOffset = useRef({ x: 0, y: 0 });
  const movedRef = useRef(false);
  const SIZE = 64;

  const defaultPos = () => ({
    x: (typeof window !== "undefined" ? window.innerWidth : 400) - SIZE - 16,
    y: (typeof window !== "undefined" ? window.innerHeight : 800) - SIZE - 96,
  });

  // START opens NOTHING — the execution popup (window.triggerExecutionToast)
  // is the ONLY popup, opened by scanner Execute and auto trading. STOP
  // closes it. Navigating while running does NOT auto-open either.
  useEffect(() => {
    if (!running && prevRunning.current) {
      setOpen(false);
    }
    prevRunning.current = running;
  }, [running]);

  // Respect prefers-reduced-motion: lines show instantly, no blinking cursor.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const queue = queueRef.current!;
    const apply = (matches: boolean) => {
      setReducedMotion(matches);
      queue.setReducedMotion(matches);
      setLines(queue.visible());
    };
    apply(media.matches);
    const onChange = (event: MediaQueryListEvent) => apply(event.matches);
    media.addEventListener?.("change", onChange);
    return () => media.removeEventListener?.("change", onChange);
  }, []);

  // The typing clock. 30ms tick; TerminalQueue speeds up when lines wait.
  useEffect(() => {
    const queue = queueRef.current!;
    const id = window.setInterval(() => {
      if (queue.step(Date.now())) setLines(queue.visible());
    }, 30);
    return () => window.clearInterval(id);
  }, []);

  // Auto-scroll: follow the newest line unless the user scrolled up.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const target = scrollAfterAppend(
      { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight },
      followRef.current,
    );
    if (followRef.current) el.scrollTop = target;
  }, [lines]);

  /** Append one real line: to the queue, the native bubble, and the PiP canvas. */
  const pushLine = useCallback(
    (line: BotLogLine, origin: "log" | "result") => {
      const queue = queueRef.current!;
      if (origin === "result") {
        // The same order event can arrive on both buses — show it once.
        if (recentRef.current.includes(line.text)) return;
      }
      recentRef.current = [...recentRef.current.slice(-5), line.text];
      queue.push(line);
      setLines(queue.visible());
      // The native bubble renders the SAME lines with the SAME kind.
      const sent = callNative("pushLogKind", line.text, line.kind);
      if (!sent) callNative("pushLog", line.text);
    },
    [],
  );

  // Scanner Execute → stream trade data into the popup.
  useEffect(() => {
    const onBotLog = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: BotLogKind; text?: string }>).detail;
      if (!detail || typeof detail.text !== "string") return;
      const kind: BotLogKind =
        detail.kind === "ok" || detail.kind === "warn" || detail.kind === "error" ? detail.kind : "info";
      pushLine({ kind, text: detail.text }, "log");
    };
    window.addEventListener(BOT_LOG_EVENT, onBotLog);

    window.triggerExecutionToast = (name?: string, _image?: string, _pairData?: { symbol: string; lot_size: string | number; max_trades: number; direction?: string; stopLoss?: string | number; takeProfit?: string | number }) => {
      const eaDisplay = name || eaComment;
      // A new run starts a fresh terminal. Lines arrive from the real events.
      const queue = queueRef.current!;
      queue.reset();
      recentRef.current = [];
      setLines([]);
      followRef.current = true;
      setState("executed");
      setOpen(true);
      toast(eaDisplay, { className: "text-sm" });
    };
    window.closeExecutionToast = () => setOpen(false);
    // Live MT5 outcome — arrives on the event bus so this popup shows the real
    // result alongside the top execution toast.
    const onExecutionResult = (event: Event) => {
      const result = (event as CustomEvent<{
        ok: boolean;
        message: string;
        side?: string;
        symbol?: string;
        stopLoss?: number | string;
        takeProfit?: number | string;
        /** The broker's own order number, when the bridge reported one. */
        orderId?: string;
      }>).detail;
      const line = lineForExecutionResult(result);
      if (line) pushLine(line, "result");
      // THE VOICE LIVES IN ONE PLACE: the app-wide listener in @/routes/__root
      // announces every CONFIRMED execution once, with the broker's own
      // numbers, and refuses to repeat itself. This popup only narrates the
      // log — speaking here as well would stack two utterances on top of
      // every fill.
      // ONE NOTIFICATION PATH. The wording — title, per-session numbering, the
      // exact block on a skip — lives in @/lib/bot-notify; this listener only
      // feeds it, and it announces nothing but a CONFIRMED fill.
      notifyExecutionResult({
        ok: result.ok,
        message: result.message,
        side: result.side,
        symbol: result.symbol,
        lotSize: (result as { lotSize?: number | null }).lotSize ?? null,
        entry: (result as { entry?: number | null }).entry ?? null,
      });
    };
    window.addEventListener("eamp:execution-result", onExecutionResult);
    // Compatibility no-op — visibility is store-driven now.
    window.showBotStarted = () => {};
    return () => {
      window.removeEventListener(BOT_LOG_EVENT, onBotLog);
      delete window.triggerExecutionToast;
      delete window.closeExecutionToast;
      window.removeEventListener("eamp:execution-result", onExecutionResult);
      delete window.showBotStarted;
    };
  }, [pushLine, eaComment]);

  // Pointer-drag anywhere on the button; a tap (no movement) toggles the popup.
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    const start = pos ?? defaultPos();
    dragOffset.current = { x: event.clientX - start.x, y: event.clientY - start.y };
    movedRef.current = false;
    setPos(start);
    setDragging(true);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    const width = typeof window !== "undefined" ? window.innerWidth : 400;
    const height = typeof window !== "undefined" ? window.innerHeight : 800;
    const next = {
      x: clamp(event.clientX - dragOffset.current.x, 4, width - SIZE - 4),
      y: clamp(event.clientY - dragOffset.current.y, 4, height - SIZE - 4),
    };
    const start = pos ?? defaultPos();
    if (Math.abs(next.x - start.x) > 3 || Math.abs(next.y - start.y) > 3) movedRef.current = true;
    setPos(next);
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragging(false);
    // A genuine tap (no drag) toggles the popup; a drag does not.
    if (!movedRef.current) setOpen((value) => !value);
  };

  // The floating BUTTON only exists while the robot is running, but the popup
  // must always be able to appear (scanner Execute shows it even when idle).
  // Native app → never render web floating UI (the native bubble is the popup).
  if (nativeApp) return null;
  if (!running && !open) return null;

  const style: React.CSSProperties = {
    ...(pos
      ? { left: pos.x, top: pos.y }
      : { right: 16, bottom: `calc(96px + var(--sa-bottom))` }),
    position: "fixed" as const,
    touchAction: "none",
    border: "3px solid var(--accent)",
    boxShadow: "0 0 18px var(--accent), 0 0 36px var(--accent-soft)",
  };

  const onLogScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    followRef.current = isNearBottom({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    });
  };

  const cursor = (
    <span
      aria-hidden
      className={`terminal-cursor ml-0.5 inline-block align-middle ${
        reducedMotion ? "opacity-100" : "animate-[cursorBlink_1s_steps(1)_infinite]"
      } text-current`}
    >
      ▋
    </span>
  );

  return (
    <>
      {/* Floating bot button — glow ring + dot, draggable anywhere */}
      <div
        ref={btnRef}
        role="button"
        tabIndex={0}
        aria-label={`${eaName} running — open trade log`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") setOpen((value) => !value);
        }}
        style={style}
        className={`z-[9998] flex size-[64px] select-none items-center justify-center rounded-full bg-card transition-transform ${
          dragging ? "scale-110 cursor-grabbing" : "cursor-grab"
        }`}
      >
        <img src={eaImage} alt={eaName} className="size-full rounded-full object-cover" />
        <span className="absolute -bottom-0.5 -right-0.5 size-3.5 rounded-full border-2 border-border bg-primary shadow-[0_0_8px_var(--primary)]" />
      </div>

      {/* 320px popup with EA header + live terminal */}
      {open && (
        <div
          role="dialog"
          aria-label={`${eaName} trade log`}
          className="if-card fixed bottom-[172px] right-3 z-[9999] w-[320px] max-w-[calc(100vw-24px)] animate-[popUp_0.25s_ease] overflow-hidden rounded-[20px] border-2 border-border bg-card shadow-[0_0_30px_var(--accent-soft)]"
          style={{ marginBottom: "var(--sa-bottom)" }}
        >
          {/* EA image header */}
          <div className="relative h-[180px] w-full bg-background">
            <img src={eaImage} alt={eaName} className="size-full object-cover" />
            <div className="absolute inset-0 bg-gradient-to-t from-background via-background/20 to-transparent" />
            <button
              type="button"
              aria-label="Float over other apps"
              onClick={() => void enterPip()}
              className="absolute left-3 top-3 flex size-8 items-center justify-center rounded-full bg-background/60 text-foreground backdrop-blur"
            >
              <PictureInPicture2 className="size-4" />
            </button>
            <button
              type="button"
              aria-label="Close trade log"
              onClick={() => setOpen(false)}
              className="absolute right-3 top-3 flex size-8 items-center justify-center rounded-full bg-background/60 text-foreground backdrop-blur"
            >
              ✕
            </button>
            <div className="absolute inset-x-4 bottom-3">
              <h2 className="text-[20px] font-black leading-tight text-foreground drop-shadow-[0_2px_4px_var(--background)]">{eaName}</h2>
              <div className="mt-1.5 flex items-center gap-2">
                <span className="size-3 rounded-full bg-primary shadow-[0_0_8px_var(--primary)]" />
                <span className="text-[12px] font-bold tracking-widest text-primary">SERVER CONNECTED</span>
              </div>
            </div>
          </div>

          {/* Live terminal panel — header row + typing log */}
          <div className="flex flex-col border-t border-border bg-card">
            <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
              <span className="font-mono text-[10px] font-bold uppercase tracking-[0.2em] text-muted-foreground">
                {BOT_MESSAGES.terminalTitle()}
              </span>
              <span
                className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-widest ${
                  active ? "border-primary/40 text-primary" : "border-border text-muted-foreground"
                }`}
              >
                {active ? "running" : "stopped"}
              </span>
            </div>
            <div
              ref={scrollRef}
              onScroll={onLogScroll}
              data-testid="bot-terminal-log"
              className="if-well max-h-[200px] min-h-[92px] overflow-y-auto overflow-x-hidden p-3 font-mono text-[12px] leading-[20px]"
            >
              {lines.length === 0 ? (
                <div className="flex gap-1.5 text-muted-foreground">
                  <span>{">"}</span>
                  {cursor}
                </div>
              ) : (
                lines.map((line, index) => {
                  const isLast = index === lines.length - 1;
                  return (
                    <div key={index} className="flex gap-1.5 whitespace-pre-wrap break-words">
                      <span className="shrink-0 text-muted-foreground">{">"}</span>
                      <span className={kindClass(line.kind)}>
                        {line.text}
                        {isLast ? cursor : null}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      <style>{`@keyframes popUp{from{transform:translateY(15px) scale(0.95);opacity:0}to{transform:translateY(0) scale(1);opacity:1}}@keyframes cursorBlink{0%,49%{opacity:1}50%,100%{opacity:0}}@media (prefers-reduced-motion: reduce){.terminal-cursor{animation:none !important;opacity:1 !important}}`}</style>

      {/* Hidden PiP pipeline: canvas → video stream (Chrome floats it above apps) */}
      <canvas ref={canvasRef} width={320} height={340} className="hidden" aria-hidden />
      <video
        ref={videoRef}
        muted
        playsInline
        aria-hidden
        className="pointer-events-none fixed bottom-0 right-0 size-px opacity-0"
      />
    </>
  );
}

export default DraggableBotPopup;
