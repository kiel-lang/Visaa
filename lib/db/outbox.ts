import "server-only";
import type postgres from "postgres";
import { z } from "zod";
import { withRole } from "./index";

/**
 * Outbox delivery (the dispatcher's side). Rows move
 * pending|failed → sending → sent | failed (retry later) | dead.
 * Claiming is one UPDATE ... FOR UPDATE SKIP LOCKED, so two dispatchers never
 * take the same row, and a sent row is never claimed again.
 * Runs as visaaa_control: the dispatcher reads the Slack token from Vault.
 */

/** A row stuck in "sending" this long is assumed crashed mid-send and retried (at-least-once). */
export const STALE_SENDING_MINUTES = 10;

const ClaimedSchema = z.object({
  id: z.uuid(),
  dedupe_key: z.string(),
  agent_id: z.string().nullable(),
  channel: z.string(),
  kind: z.string(),
  payload: z.record(z.string(), z.unknown()),
  attempts: z.number().int(),
  max_attempts: z.number().int(),
});
export type ClaimedOutbox = {
  id: string;
  dedupeKey: string;
  agentId: string | null;
  channel: string;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
};

export async function claimDueOutbox(limit: number): Promise<ClaimedOutbox[]> {
  const n = Math.max(1, Math.min(100, Math.floor(limit)));
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      UPDATE outbox SET status = 'sending', attempts = attempts + 1
       WHERE id IN (
         SELECT id FROM outbox
          WHERE (status IN ('pending', 'failed') AND next_attempt_at <= now())
             OR (status = 'sending' AND updated_at < now() - make_interval(mins => ${STALE_SENDING_MINUTES}))
          ORDER BY next_attempt_at
          LIMIT ${n}
          FOR UPDATE SKIP LOCKED)
      RETURNING id, dedupe_key, agent_id, channel, kind, payload, attempts, max_attempts`;
    return rows.map((r) => {
      const p = ClaimedSchema.parse(r);
      return {
        id: p.id,
        dedupeKey: p.dedupe_key,
        agentId: p.agent_id,
        channel: p.channel,
        kind: p.kind,
        payload: p.payload,
        attempts: p.attempts,
        maxAttempts: p.max_attempts,
      };
    });
  });
}

export async function markOutboxSent(id: string, ref: Record<string, string>): Promise<void> {
  await withRole("visaaa_control", (tx) => tx`
    UPDATE outbox SET status = 'sent', sent_at = now(), last_error = NULL, sent_ref = ${tx.json(ref as postgres.JSONValue)}
     WHERE id = ${id} AND status = 'sending'`);
}

/** Put a claimed row back without counting the attempt (agent paused). */
export async function holdOutbox(id: string, delaySeconds: number): Promise<void> {
  await withRole("visaaa_control", (tx) => tx`
    UPDATE outbox SET status = 'pending', attempts = greatest(attempts - 1, 0),
                      next_attempt_at = now() + make_interval(secs => ${delaySeconds}), last_error = 'held: agent paused'
     WHERE id = ${id} AND status = 'sending'`);
}

/** A failed attempt: retry after `delaySeconds`, or give up (dead) when `dead`. */
export async function failOutbox(id: string, error: string, delaySeconds: number, dead: boolean): Promise<void> {
  await withRole("visaaa_control", (tx) => tx`
    UPDATE outbox SET status = ${dead ? "dead" : "failed"}, last_error = ${error.slice(0, 500)},
                      next_attempt_at = now() + make_interval(secs => ${delaySeconds})
     WHERE id = ${id} AND status = 'sending'`);
}
