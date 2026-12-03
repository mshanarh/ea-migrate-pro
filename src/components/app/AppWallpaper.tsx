import { useCustomization, WALLPAPER_IMAGE } from "@/lib/app-customization";

/**
 * THE "GTA 6 WALLPAPER" APPEARANCE BACKDROP.
 *
 * A fixed, pointer-transparent layer that renders as a z-0 sibling of the root
 * content wrapper (which carries zIndex 1), so every card, heading, button and
 * the bottom dock paints ABOVE it. It mounts only while the wallpaper choice is
 * active, which is also what keeps the image out of the bundle and off the
 * network until someone selects it.
 *
 * The `<img>` is `object-fit: cover` and centred, so it fills every phone size
 * edge to edge — no stretching, no letterboxing and nothing left uncovered
 * behind the bottom nav. The scrim above it is built from the interface's own
 * surface tokens (styles.css), not a fixed colour, and it is what guarantees
 * contrast for the text in both Black and White modes.
 */
export function AppWallpaper() {
  const { background } = useCustomization();
  if (background !== "gta6") return null;

  return (
    <div
      aria-hidden
      data-eamp-wallpaper
      className="app-wallpaper pointer-events-none fixed inset-0 z-0 overflow-hidden"
    >
      <img
        src={WALLPAPER_IMAGE}
        alt=""
        className="app-wallpaper-image size-full object-cover object-center"
        decoding="async"
        draggable={false}
      />
      <span className="app-wallpaper-scrim" />
    </div>
  );
}

export default AppWallpaper;
