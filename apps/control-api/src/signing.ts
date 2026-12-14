import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-agentphone-signature";
export const TIMESTAMP_HEADER = "x-agentphone-timestamp";
export const REPLAY_WINDOW_MS = 5 * 60 * 1000;

export function sign(secret: string, timestampMs: number, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestampMs}.${body}`).digest("hex")}`;
}

export function signedHeaders(secret: string, body: string, now = Date.now()): Record<string, string> {
  return {
    "content-type": "application/json",
    [TIMESTAMP_HEADER]: String(now),
    [SIGNATURE_HEADER]: sign(secret, now, body),
  };
}

export type VerifyResult = { ok: true } | { ok: false; reason: "missing" | "stale" | "mismatch" };

export function verify(
  secret: string,
  body: string,
  signature: string | undefined,
  timestamp: string | undefined,
  now = Date.now(),
): VerifyResult {
  if (!signature || !timestamp) return { ok: false, reason: "missing" };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > REPLAY_WINDOW_MS) return { ok: false, reason: "stale" };
  const expected = Buffer.from(sign(secret, ts, body));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: "mismatch" };
  return { ok: true };
}
