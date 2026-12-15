export type GenerateRobotKeyResult =
  | { ok: true; key_code: string; ea_id: string | null; mentor_id: string | null }
  | { ok: false; error: string };

/** Create a host robot key in KV through /api/generate-robot-key. */
export async function generateRobotKey(
  email: string,
  eaId?: string,
  mentorId?: string,
): Promise<GenerateRobotKeyResult> {
  try {
    const response = await fetch("/api/generate-robot-key", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: email.trim().toLowerCase(),
        ...(eaId ? { eaId } : {}),
        ...(mentorId ? { mentorId } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const payload = (await response.json().catch(() => null)) as
      | { ok?: boolean; key_code?: string; ea_id?: string | null; mentor_id?: string | null; error?: string }
      | null;
    if (!payload || payload.ok !== true || !payload.key_code) {
      return { ok: false, error: payload?.error ?? `Could not create the robot key (HTTP ${response.status})` };
    }
    return {
      ok: true,
      key_code: payload.key_code,
      ea_id: payload.ea_id ?? null,
      mentor_id: payload.mentor_id ?? null,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Could not create the robot key",
    };
  }
}
