/**
 * THE MENTOR ID — a unique three-digit number for every portal account.
 * Allocation now lives in KV through /api/account (`ensure-mentor-id`); these
 * pure helpers remain for validation and ID formatting.
 */
const ID_PATTERN = /^\d{3}$/;
const MIN_ID = 1;
const MAX_ID = 999;
const SPACE_WARN_RATIO = 0.9;

/** Is this a well-formed ID? Anything else is treated as absent. */
export function isValidMentorId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

/** The lowest three-digit ID not in `taken`. `null` when the space is full. */
export function lowestFreeId(taken: Set<string>): string | null {
  for (let value = MIN_ID; value <= MAX_ID; value++) {
    const candidate = String(value).padStart(3, "0");
    if (!taken.has(candidate)) return candidate;
  }
  return null;
}

/** Loud, early warning that the 3-digit space is nearly exhausted. */
export function assertSpaceLeft(accounts: number): void {
  if (accounts >= MAX_ID * SPACE_WARN_RATIO) {
    console.warn(
      `[mentor-id] ${accounts} accounts against ${MAX_ID} three-digit slots — ` +
        `uniqueness still holds, but the space is nearly full and the scheme needs widening.`,
    );
  }
}
