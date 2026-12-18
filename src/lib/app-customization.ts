import { useSyncExternalStore } from "react";
import { colourCycleAccentId, subscribeColourCycle } from "@/lib/color-cycle";
import { setBottomNavStyle } from "@/lib/bottom-nav-style";
import {
  applyAppearanceMode,
  applyInterfaceDefinition,
  themeDefinitionFor,
  type AppearanceMode,
} from "@/lib/interface-themes";

export const ACCENT_COLORS = [
  { id: "inferno-red", name: "Inferno Red", value: "#FF2D2D" },
  { id: "solar-orange", name: "Solar Orange", value: "#FF9500" },
  { id: "cyber-yellow", name: "Cyber Yellow", value: "#FFD700" },
  { id: "lime", name: "Lime", value: "#B4FF39" },
  { id: "neon-green", name: "Neon Green", value: "#00FF88" },
  { id: "emerald", name: "Emerald", value: "#10B981" },
  { id: "teal", name: "Teal", value: "#14B8A6" },
  { id: "electric-blue", name: "Electric Blue", value: "#0096FF" },
  { id: "cyan", name: "Cyan", value: "#00E5FF" },
  { id: "sky", name: "Sky", value: "#38BDF8" },
  { id: "blueprint-blue", name: "Blueprint Blue", value: "#0066FF" },
  { id: "indigo", name: "Indigo", value: "#6366F1" },
  { id: "void-purple", name: "Void Purple", value: "#8A2BE2" },
  { id: "royal-purple", name: "Royal Purple", value: "#A855F7" },
  { id: "magenta", name: "Magenta", value: "#FF00E5" },
  { id: "pink", name: "Pink", value: "#FF4FA3" },
  { id: "rose", name: "Rose", value: "#F43F5E" },
  { id: "gold", name: "Gold", value: "#E7B53A" },
  { id: "champagne", name: "Champagne", value: "#F5D491" },
  { id: "titanium", name: "Titanium", value: "#B8C0CC" },
  { id: "crimson", name: "Crimson", value: "#DC143C" },
  { id: "plasma", name: "Plasma Pink", value: "#FF2E88" },
  { id: "ultraviolet", name: "Ultraviolet", value: "#7B2FFF" },
  { id: "matrix", name: "Matrix Green", value: "#00FF41" },
  { id: "aquamarine", name: "Aquamarine", value: "#7FFFD4" },
  { id: "copper", name: "Copper", value: "#B87333" },
  // Second wave of accents — cooler tones, metallics and deeper shades, so
  // every hue family has more than one note to pick from (and the tap-to-cycle
  // effect walks through all of them).
  { id: "mint", name: "Mint", value: "#7CFFCB" },
  { id: "arctic", name: "Arctic", value: "#9FE8FF" },
  { id: "lavender", name: "Lavender", value: "#C4B5FD" },
  { id: "orchid", name: "Orchid", value: "#DA70D6" },
  { id: "galaxy", name: "Galaxy", value: "#4C1D95" },
  { id: "midnight", name: "Midnight", value: "#1E3A8A" },
  { id: "steel", name: "Steel", value: "#64748B" },
  { id: "coral", name: "Coral", value: "#FF7F50" },
  { id: "peach", name: "Peach", value: "#FFB4A2" },
  { id: "rust", name: "Rust", value: "#B7410E" },
  { id: "bronze", name: "Bronze", value: "#CD7F32" },
  { id: "sand", name: "Sand", value: "#E1C699" },
  // Algohost trade palette — the red/amber/green tokens the Android layer
  // uses for trade-execution notifications and the primary contact colour.
  { id: "algohost-red", name: "Algohost Red", value: "#E11D48" },
  { id: "algohost-amber", name: "Algohost Amber", value: "#F97316" },
  { id: "algohost-green", name: "Algohost Green", value: "#22C55E" },
  { id: "white", name: "White", value: "#FFFFFF" },
] as const;

export const INTERFACE_THEMES = [
  { id: "NOVA CORE", name: "NOVA CORE", description: "Clean & bold" },
  { id: "PHANTOM PULSE", name: "PHANTOM PULSE", description: "Circular glow" },
  { id: "TITAN EDGE", name: "TITAN EDGE", description: "Aggressive scanner" },
  { id: "PRIME FORGE", name: "PRIME FORGE", description: "Key activation classic" },
  { id: "BLUEPRINT EDGE", name: "BLUEPRINT EDGE", description: "Blue robot console" },
  { id: "CRIMSON NAVIGATOR", name: "CRIMSON NAVIGATOR", description: "Laid-back red console" },
  { id: "NAVIGATOR PLUS", name: "NAVIGATOR PLUS", description: "White circle on red" },
  { id: "PABLO CRIMSON", name: "PABLO CRIMSON", description: "Mentor favourite" },
  { id: "PABLO ELITE", name: "PABLO ELITE", description: "Sniper focus mode" },
  { id: "QUANTUM BLUE", name: "QUANTUM BLUE", description: "Ice-blue circle" },
  { id: "DARKWEB AI", name: "DARKWEB AI", description: "Black sniper studio" },
  { id: "SUPREME EQUINOX", name: "SUPREME EQUINOX", description: "Dual accent layout" },
  { id: "ULTRON MEGA", name: "ULTRON MEGA", description: "Heavy metal console" },
  { id: "EA CLOUD", name: "EA CLOUD", description: "Green ladder classic" },
  { id: "SNIFFER", name: "Sniper", description: "Connected robot controls" },
  { id: "PHOENIX", name: "Phoenix", description: "Split control robot list" },
  { id: "VORTEX 1", name: "Vortex 1", description: "Glowing robot card" },
  { id: "APEX SNIPER", name: "Apex Sniper", description: "Floating avatar & dark glass tiles" },
  { id: "UNLIMITED BULL", name: "Unlimited Bull", description: "Portrait hero & stadium controls" },
  { id: "NEON VICE", name: "Neon Vice", description: "Sunset neon glass" },
] as const;

export const FONT_OPTIONS = [
  { id: "Inter", name: "Inter", description: "Modern & Clean" },
  { id: "Space Grotesk", name: "Space Grotesk", description: "Futuristic Tech" },
  { id: "JetBrains Mono", name: "JetBrains Mono", description: "Monospace Coding" },
  { id: "Orbitron", name: "Orbitron", description: "Sci-Fi Digital" },
  { id: "Rajdhani", name: "Rajdhani", description: "Bold Angular" },
  { id: "Audiowide", name: "Audiowide", description: "Retro Gaming" },
  { id: "Michroma", name: "Michroma", description: "Wide Cinematic", pro: true },
  { id: "Teko", name: "Teko", description: "Mecha Industrial", pro: true },
  { id: "Syncopate", name: "Syncopate", description: "Editorial Bold", pro: true },
  { id: "Cinzel", name: "Cinzel", description: "Luxury Serif", pro: true },
  { id: "Major Mono Display", name: "Major Mono Display", description: "Brutalist Mono", pro: true },
  { id: "Bruno Ace SC", name: "Bruno Ace SC", description: "Hyper Modern", pro: true },
  { id: "Russo One", name: "Russo One", description: "Heavy Display", pro: true },
  {
    id: "Rubik Glitch",
    name: "Rubik Glitch",
    description: "Glitched Display",
  },
] as const;

export type InterfaceThemeId = (typeof INTERFACE_THEMES)[number]["id"];
export type AccentColorId = (typeof ACCENT_COLORS)[number]["id"];
export type FontOptionId = (typeof FONT_OPTIONS)[number]["id"];

/**
 * FONT AND INTERFACE STYLE ARE INDEPENDENT PREFS.
 *
 * An interface style owns colour, background, radii, borders, shadows, header
 * treatment and the bottom nav — never a typeface. Picking a style used to
 * overwrite the chosen font with the style's "signature" face, which is why
 * switching Quantum Blue → Ultron Mega silently reset the Settings choice.
 * There is deliberately no theme → font map any more.
 */

const DEFAULT_COLOR: AccentColorId = "solar-orange";
const DEFAULT_THEME: InterfaceThemeId = "NOVA CORE";
const DEFAULT_FONT: FontOptionId = "Orbitron";

const COLOR_KEY = "ea_migrate_color";
const THEME_KEY = "ea_migrate_theme";
const FONT_KEY = "ea_migrate_font";

/**
 * APPEARANCE MODE — BLACK or WHITE.
 *
 * BLACK: obsidian canvas with the selected interface's own dark surfaces.
 *
 * WHITE: white canvas AND light surfaces with dark ink (the light tokens are
 * published by applyAppearanceMode, see WHITE_SURFACE_TOKENS in
 * lib/interface-themes.ts). The interface's layout, accent, radii and controls
 * are unchanged — only the base palette flips, so every card, dialog and the
 * bottom dock stay readable instead of white text on a pale card.
 */
export const APPEARANCE_KEY = "eamp.appearanceMode";
export const DEFAULT_APPEARANCE_MODE: AppearanceMode = "black";

/**
 * APP BACKGROUND — WHICH CANVAS SITS BEHIND THE INTERFACE.
 *
 * "default" leaves the selected interface's own canvas in charge (Black or
 * White, exactly as before). "gta6" paints the bundled neon-sunset wallpaper
 * behind every app screen until another appearance card is picked, which puts
 * the normal canvas straight back. The choice is saved under its own key, the
 * same way the appearance mode is, so it survives reloads and restarts.
 */
export type AppBackground = "default" | "gta6";
export const APP_BACKGROUND_KEY = "eamp.appBackground";
export const DEFAULT_APP_BACKGROUND: AppBackground = "default";
/**
 * Public-folder assets, never imported through the bundler: the wallpaper is
 * only fetched when the choice is active, and the thumbnail when the Settings
 * picker scrolls into view. No bytes of it live in the JS entry chunk.
 */
export const WALLPAPER_IMAGE = "/wallpapers/gta6-vice-city.webp";
export const WALLPAPER_THUMBNAIL = "/wallpapers/gta6-vice-city-thumb.webp";

/** One entry per card the Settings "Theme Mode" section draws. */
export const APPEARANCE_CHOICES: ReadonlyArray<{
  mode: AppearanceMode;
  /** Which canvas this card puts behind the app. */
  background: AppBackground;
  title: string;
  body: string;
}> = [
  {
    mode: "black",
    background: "default",
    title: "Black / Dark",
    body: "Obsidian glass, pure white text, accent glow.",
  },
  {
    mode: "white",
    background: "default",
    title: "White / Light",
    body: "White canvas with light cards and dark text. Your interface's layout, accent and controls stay.",
  },
  {
    mode: "black",
    background: "gta6",
    title: "GTA 6 Wallpaper",
    body: "Original neon Vice City sunset behind every screen, under a readable scrim.",
  },
];

export function accentColorValue(id: string): string {
  // A raw custom HEX is a first-class choice: every surface reads its colour
  // through this function, so the ambient light, borders, buttons and icons
  // follow it exactly like a named palette colour.
  if (/^#[0-9a-f]{6}$/i.test(id)) return id.toUpperCase();
  return (ACCENT_COLORS.find((color) => color.id === id) ?? ACCENT_COLORS[1]).value;
}

/**
 * THE WHOLE-APP FONT — ONE STACK, PUBLISHED AS A CSS VARIABLE.
 *
 * Every element in the app reads `--app-font` (see the font block in
 * styles.css), so the Settings choice reaches headers, body copy, numbers, the
 * bottom nav and the popups on EVERY interface style. Interface definitions no
 * longer carry a typeface of their own: a theme supplies colour, shape and
 * layout, the user supplies the font. The only face that may override the
 * choice is the choice itself (Rubik Glitch included, once it is picked).
 */
export const APP_FONT_VAR = "--app-font";

export function fontStack(id: string): string {
  return `'${id}', system-ui, -apple-system, "Segoe UI", sans-serif`;
}

/**
 * REMOVE THE APP FONT — used when the document becomes the mentor portal.
 *
 * The app's picked face is a user preference for the APP; the portal has its
 * own hardcoded font (src/styles.css). Dropping the inline variable lets the
 * stylesheet's value apply instead of leaking a glitch/techno face into the
 * portal.
 */
export function clearFontStack(): void {
  if (typeof document === "undefined") return;
  document.documentElement.style.removeProperty(APP_FONT_VAR);
  document.documentElement.removeAttribute("data-app-font");
}

/** Publish the selected font to <html>; safe to call on every render/effect. */
export function applyFontStack(id: string): string {
  const stack = fontStack(id);
  if (typeof document !== "undefined") {
    document.documentElement.style.setProperty(APP_FONT_VAR, stack);
    document.documentElement.setAttribute("data-app-font", id);
  }
  return stack;
}

export type AppCustomizationState = {
  color: AccentColorId;
  theme: InterfaceThemeId;
  font: FontOptionId;
  /** Home canvas color; does not change the selected interface style. */
  appearanceMode: AppearanceMode;
  /** Normal canvas or the bundled wallpaper — independent of the interface. */
  background: AppBackground;
};

type Customization = AppCustomizationState;

const defaults: Customization = {
  color: DEFAULT_COLOR,
  theme: DEFAULT_THEME,
  font: DEFAULT_FONT,
  appearanceMode: DEFAULT_APPEARANCE_MODE,
  background: DEFAULT_APP_BACKGROUND,
};

let state: Customization = { ...defaults };
let loaded = false;
const listeners = new Set<() => void>();

function load() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  const storedColor = window.localStorage.getItem(COLOR_KEY) as AccentColorId | null;
  const storedTheme = window.localStorage.getItem(THEME_KEY) as InterfaceThemeId | null;
  const storedFont = window.localStorage.getItem(FONT_KEY) as FontOptionId | null;
  const storedAppearance = window.localStorage.getItem(APPEARANCE_KEY);
  const storedBackground = window.localStorage.getItem(APP_BACKGROUND_KEY);
  // A font removed from the lineup falls back to the default instead of
  // rendering as an invisible system stack.
  const validFont = FONT_OPTIONS.some((option) => option.id === storedFont);
  // Accept "black" or "white" — anything else falls back to the default.
  const validAppearance =
    storedAppearance === "black" || storedAppearance === "white"
      ? storedAppearance
      : DEFAULT_APPEARANCE_MODE;
  // Only the bundled wallpaper id is accepted; anything else is the default.
  const validBackground: AppBackground =
    storedBackground === "gta6" ? "gta6" : DEFAULT_APP_BACKGROUND;
  state = {
    color: storedColor ?? DEFAULT_COLOR,
    theme: storedTheme ?? DEFAULT_THEME,
    font: validFont ? (storedFont as FontOptionId) : DEFAULT_FONT,
    appearanceMode: validAppearance,
    background: validBackground,
  };
}

function persist() {
  if (typeof window !== "undefined") {
    window.localStorage.setItem(COLOR_KEY, state.color);
    window.localStorage.setItem(THEME_KEY, state.theme);
    window.localStorage.setItem(FONT_KEY, state.font);
    window.localStorage.setItem(APPEARANCE_KEY, state.appearanceMode);
    window.localStorage.setItem(APP_BACKGROUND_KEY, state.background);
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  load();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const serverSnapshot: Customization = { ...defaults };

export function useCustomization() {
  // Tap-to-cycle interface colours (session-only, see color-cycle.ts): while
  // the effect runs, the theme's accent is the cycling one, so every screen
  // that derives colours from this hook shifts together. Nothing else in the
  // theme (or the stored preference) is touched.
  const cycleAccentId = useSyncExternalStore(
    subscribeColourCycle,
    colourCycleAccentId,
    () => null,
  );
  const base = useSyncExternalStore(
    subscribe,
    () => {
      load();
      return state;
    },
    () => serverSnapshot,
  );
  return cycleAccentId ? { ...base, color: cycleAccentId as AccentColorId } : base;
}

export function setAccentColor(id: AccentColorId) {
  load();
  state = { ...state, color: id };
  persist();
}

export function setInterfaceTheme(id: InterfaceThemeId) {
  load();
  // STYLE TOKENS ONLY. The font is a SEPARATE app-level preference
  // (`ea_migrate_font` → `--app-font`) and is never rewritten here, so a style
  // switch cannot reset the user's chosen face.
  state = { ...state, theme: id };
  persist();
  // A styled interface is a WHOLE definition (lib/interface-themes.ts): its
  // nav shape ships with it and is applied immediately, exactly like its
  // colours/surfaces (published by InterfaceThemeSync).
  const definition = themeDefinitionFor(id);
  if (definition) {
    setBottomNavStyle(definition.navStyle);
    applyInterfaceDefinition(definition);
  } else {
    applyInterfaceDefinition(null);
  }
  // The definition publishes its OWN obsidian tokens; in light mode the
  // appearance pass must run again so the white surfaces stay on top.
  applyAppearanceMode(state.appearanceMode);
}

/**
 * PUBLISH THE WALLPAPER CHOICE TO <html>.
 *
 * The attribute is the single switch the stylesheet and `applyAppearanceMode`
 * read, so the canvas can step aside for the picture and come straight back
 * when another appearance card is picked. Safe to call repeatedly.
 */
export function applyAppBackground(background: AppBackground): boolean {
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  const active = background === "gta6";
  if (active) root.setAttribute("data-app-wallpaper", "gta6");
  else root.removeAttribute("data-app-wallpaper");
  return active;
}

/**
 * PICK AN APPEARANCE CARD — the mode AND its canvas in one save.
 *
 * The wallpaper entry sits beside Black and White: choosing it stores
 * `background = "gta6"` and repaints the document into the dark chrome the
 * picture needs, so every heading, card, button and the bottom nav keep their
 * contrast over the photo. Choosing Black or White stores `"default"` and the
 * normal canvas comes straight back on the same tap.
 */
export function setAppearanceChoice(
  mode: AppearanceMode = DEFAULT_APPEARANCE_MODE,
  background: AppBackground = DEFAULT_APP_BACKGROUND,
) {
  load();
  // Clamp to the valid values only.
  const clampedMode = mode === "white" ? "white" : "black";
  const clampedBackground: AppBackground = background === "gta6" ? "gta6" : "default";
  state = { ...state, appearanceMode: clampedMode, background: clampedBackground };
  persist();
  // Attribute first: `applyAppearanceMode` reads it to decide the palette.
  applyAppBackground(clampedBackground);
  applyAppearanceMode(clampedMode);
}

/**
 * THE APPEARANCE SETTER — the only writer of `appearanceMode`.
 *
 * Accepts "black" or "white". This changes only the Home canvas background;
 * the selected interface's layout, colors and controls stay unchanged.
 * It repaints immediately (no reload) and persists the value. The background
 * choice is untouched, so switching Black ↔ White keeps the wallpaper.
 */
export function setAppearanceMode(mode: AppearanceMode = DEFAULT_APPEARANCE_MODE) {
  setAppearanceChoice(mode, getCustomization().background);
}

/** Pick just the canvas (normal vs wallpaper), keeping the appearance mode. */
export function setAppBackground(background: AppBackground) {
  setAppearanceChoice(getCustomization().appearanceMode, background);
}

export function setFontOption(id: FontOptionId) {
  load();
  // The ONLY writer of the font preference — no interface style touches it.
  state = { ...state, font: id };
  persist();
}

/** Non-hook snapshot (route guards/tests) — never used to mutate state. */
export function getCustomization(): Customization {
  load();
  return state;
}
