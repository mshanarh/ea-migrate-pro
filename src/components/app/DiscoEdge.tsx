/**
 * DISCO EDGE — one glowing frame around the app viewport.
 *
 * The frame sits above the content but never blocks taps. Its colour changes
 * in place through the active theme tokens (see `.disco-edge-frame` in
 * styles.css); nothing moves or rotates. CSS-only animation, with a slower
 * colour cycle when the device asks for reduced motion.
 */
export function DiscoEdge({ className = "" }: { className?: string }) {
  return (
    <span
      aria-hidden
      data-eamp-disco-edge
      className={`disco-edge-frame${className ? ` ${className}` : ""}`}
    />
  );
}

export default DiscoEdge;
