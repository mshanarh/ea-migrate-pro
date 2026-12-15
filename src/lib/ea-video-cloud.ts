/**
 * EA VIDEO BACKUP — browser ↔ KV through `/api/portal`.
 *
 * The old Supabase `ea_videos` table is gone. Videos are stored in Vercel
 * KV/Upstash behind /api/portal (actions saveEaVideo / loadEaVideo /
 * deleteEaVideo). Every call warns on failure so a dropped backup is not
 * mistaken for "no video uploaded".
 */
import { portalCloudConfigured } from "@/lib/portal-cloud";

async function callPortal<T extends { ok?: boolean; error?: string }>(
  action: "saveEaVideo" | "loadEaVideo" | "deleteEaVideo",
  videoId: string,
  extra: Record<string, unknown> = {},
): Promise<T | null> {
  if (!portalCloudConfigured()) {
    console.warn(`[media] ea_videos: ${action} skipped — cloud store is not configured`);
    return null;
  }
  try {
    const response = await fetch("/api/portal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, videoId, ...extra }),
      signal: AbortSignal.timeout(20_000),
    });
    const payload = (await response.json().catch(() => null)) as T | null;
    if (!payload || typeof payload.ok !== "boolean") {
      console.warn(`[media] ea_videos ${action} failed: HTTP ${response.status}`);
      return null;
    }
    return payload;
  } catch (error) {
    console.warn(
      `[media] ea_videos ${action} threw:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

/** Upsert a video backup. `true` only when the cloud actually stored it. */
export async function saveEaVideoToCloud(videoId: string, dataUrl: string): Promise<boolean> {
  const cleanId = videoId.trim();
  if (!cleanId || !dataUrl) return false;
  const reply = await callPortal<{ ok?: boolean; error?: string }>("saveEaVideo", cleanId, { dataUrl });
  if (!reply?.ok) {
    if (reply?.error) console.warn("[media] ea_videos save failed:", reply.error);
    return false;
  }
  return true;
}

/** Read a backup's data URL, or `null` when there is none / it cannot be read. */
export async function loadEaVideoFromCloud(videoId: string): Promise<string | null> {
  const cleanId = videoId.trim();
  if (!cleanId) return null;
  const reply = await callPortal<{ ok?: boolean; dataUrl?: string | null; error?: string }>(
    "loadEaVideo",
    cleanId,
  );
  if (!reply?.ok) return null;
  return typeof reply.dataUrl === "string" && reply.dataUrl ? reply.dataUrl : null;
}

/** Delete a backup. `true` only when the store answered that it is gone. */
export async function deleteEaVideoFromCloud(videoId: string): Promise<boolean> {
  const cleanId = videoId.trim();
  if (!cleanId) return true;
  const reply = await callPortal<{ ok?: boolean; error?: string }>("deleteEaVideo", cleanId);
  return reply?.ok === true;
}
