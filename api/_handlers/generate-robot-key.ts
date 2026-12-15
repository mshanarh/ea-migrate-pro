/**
 * POST /api/generate-robot-key — create a host robot key in KV
 * (`eamp:robot-keys`, field = key code, value = JSON record).
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  kvCommand,
  parseBody,
  storeConfigured,
  type ApiRequest,
  type ApiResponse,
} from "./_registry.js";

const bodySchema = z.object({
  email: z.string().trim().toLowerCase().refine((value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)),
  eaId: z.string().trim().optional(),
  mentorId: z.string().trim().optional(),
});

const ROBOT_KEYS = "eamp:robot-keys";

function createKeyCode() {
  return `EA-${Math.random().toString(36).substring(2, 8).toUpperCase()}-${Date.now().toString().slice(-4)}`;
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    response.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }

  const parsed = bodySchema.safeParse(parseBody(request));
  if (!parsed.success) {
    response.status(400).json({ ok: false, error: "email is required and must be a valid inbox" });
    return;
  }
  if (!storeConfigured()) {
    response.status(503).json({ ok: false, error: "Robot key storage is not configured" });
    return;
  }

  const { email, eaId, mentorId } = parsed.data;
  try {
    let code = createKeyCode();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const existing = await kvCommand(["HEXISTS", ROBOT_KEYS, code]);
      if (Number(existing) === 0) break;
      code = createKeyCode();
    }
    const record = {
      id: randomUUID(),
      key_code: code,
      ea_id: eaId || null,
      mentor_id: mentorId || null,
      is_used: false,
      used_by_email: null,
      created_by: email,
      created_at: new Date().toISOString(),
    };
    await kvCommand(["HSET", ROBOT_KEYS, code, JSON.stringify(record)]);
    response.status(201).json({
      ok: true,
      key_code: record.key_code,
      ea_id: record.ea_id,
      mentor_id: record.mentor_id,
    });
  } catch (error) {
    console.error("[generate-robot-key]", error);
    response.status(503).json({ ok: false, error: "Could not create the robot key" });
  }
}
