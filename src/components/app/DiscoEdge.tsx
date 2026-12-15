/**
 * DISCO EDGE — one reusable glowing border whose colours cycle in place.
 *
 * `frame` draws a thin glowing edge around the whole app viewport.
 * `card` draws the same edge around a positioned card (the Scanner result
 * card after it gives a BUY or SELL signal).
 *
 * Every colour comes from the active theme tokens (see `.disco-edge` in
 * styles.css); no colour value is written here. The animation is CSS-only
 * (colour/opacity on a 2-pixel border, no JS loop) and turns off when the
 * device has "reduce motion" switched on.
 */
export type DiscoEdgeProps = {
  variant?: "frame" | "card";
  className?: string;
};

export function DiscoEdge({ variant = "card", className = "" }: DiscoEdgeProps) {
  return (
    <span
      aria-hidden
      data-eamp-disco-edge
      className={`disco-edge disco-edge-${variant}${className ? ` ${className}` : ""}`}
    />
  );
}

export default DiscoEdge;
