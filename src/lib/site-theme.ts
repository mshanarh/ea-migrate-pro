import { useEffect } from "react";

/**
 * PUBLIC SITE THEME — deep navy + electric blue.
 *
 * The landing page, Sign In and Sign Up publish the `site-theme` class on
 * <html> while they are mounted. The palette itself lives in styles.css
 * (`html.site-theme { … }`), so every token utility (bg-background, bg-card,
 * text-primary, border-border, panel, hero-glow …) paints from it — and so do
 * dialogs and sheets, which Radix portals to <body> outside the page wrapper.
 *
 * The class is removed on unmount, so the dashboard and the in-app interface
 * never inherit the marketing palette.
 */
export const SITE_THEME_CLASS = "site-theme";

export function useSiteTheme() {
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add(SITE_THEME_CLASS);
    return () => root.classList.remove(SITE_THEME_CLASS);
  }, []);
}
