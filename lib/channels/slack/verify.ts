import { createHmac, timingSafeEqual } from "node:crypto";

export const SLACK_MAX_SKEW_SECONDS = 5 * 60;

export type SignatureResult = { ok: true } | { ok: false; reason: "missing" | "malformed" | "stale" | "bad-signature" };

/**
 * Verify a Slack request: v0 HMAC-SHA256 over `v0:{timestamp}:{rawBody}`,
 * a 5-minute timestamp window (both directions) and a timing-safe compare.
 * `rawBody` must be the exact bytes Slack sent, so read `request.text()`
 * before any parsing. Replays inside the window are caught by event dedupe.
 */
export function verifySlackSignature(args: {
  signingSecret: string;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  rawBody: string;
  /** Unix seconds. Injectable for tests. */
  now?: number;
}): SignatureResult {
  const { signingSecret, timestamp, signature, rawBody } = args;
  if (!timestamp || !signature || !signingSecret) return { ok: false, reason: "missing" };
  if (!/^\d{1,12}$/.test(timestamp) || !/^v0=[0-9a-f]{64}$/.test(signature)) return { ok: false, reason: "malformed" };

  const now = args.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > SLACK_MAX_SKEW_SECONDS) return { ok: false, reason: "stale" };

  const expected = signSlackBody(signingSecret, timestamp, rawBody);
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "bad-signature" };
  return { ok: true };
}

/** Compute the `v0=...` signature. Exported for tests and fixtures. */
export function signSlackBody(signingSecret: string, timestamp: string, rawBody: string): string {
  return "v0=" + createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex");
}
