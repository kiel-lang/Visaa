import "server-only";
import type { Inngest } from "inngest";
import type { Channel } from "../channels/types";
import { isPaused } from "../db";
import { claimDueOutbox, failOutbox, holdOutbox, markOutboxSent } from "../db/outbox";
import { ConsolePayloadSchema, OutboxPayloadSchema } from "../db/runtime";

/**
 * Outbox dispatcher. Claims due rows, checks the producing agent is not
 * paused, sends through the Slack channel (web console updates are just
 * marked sent), and marks each row sent, or
 * failed with exponential backoff, or dead after max_attempts.
 *
 * Idempotent on the dedupe key: a row is claimed by exactly one dispatcher
 * (FOR UPDATE SKIP LOCKED) and a sent row is never claimed again. Delivery
 * is at-least-once only for a dispatcher that crashes between Slack
 * accepting the message and the row being marked sent (see STALE_SENDING_MINUTES).
 */

export const OUTBOX_DISPATCH_EVENT = "visaaa/outbox.dispatch";
export const PAUSED_HOLD_SECONDS = 300;
export const BASE_BACKOFF_SECONDS = 30;
export const MAX_BACKOFF_SECONDS = 3600;

export type DispatchDeps = {
  slack: Pick<Channel, "send">;
  isPaused?: (agentId: string) => Promise<boolean>;
  batch?: number;
};

export type DispatchReport = { sent: number; held: number; failed: number; dead: number; invalid: number };

export function backoffSeconds(attempts: number): number {
  return Math.min(MAX_BACKOFF_SECONDS, BASE_BACKOFF_SECONDS * 2 ** Math.max(0, attempts - 1));
}

export async function dispatchOutbox(deps: DispatchDeps): Promise<DispatchReport> {
  const report: DispatchReport = { sent: 0, held: 0, failed: 0, dead: 0, invalid: 0 };
  const paused = deps.isPaused ?? isPaused;
  const rows = await claimDueOutbox(deps.batch ?? 25);
  for (const row of rows) {
    // Pause is checked at the side-effect boundary. Unknown → paused (fail closed).
    if (row.agentId) {
      let held: boolean;
      try {
        held = await paused(row.agentId);
      } catch {
        held = true;
      }
      if (held) {
        await holdOutbox(row.id, PAUSED_HOLD_SECONDS);
        report.held++;
        continue;
      }
    }

    // The web console reads sent rows itself: delivering one is marking it sent.
    if (row.channel === "web" && row.kind === "console.post" && ConsolePayloadSchema.safeParse(row.payload).success) {
      await markOutboxSent(row.id, { channel: "web", conversation: "console", id: row.id });
      report.sent++;
      continue;
    }

    const payload = OutboxPayloadSchema.safeParse(row.payload);
    if (row.channel !== "slack" || !payload.success) {
      await failOutbox(row.id, `unsupported outbox item (${row.channel}/${row.kind})`, 0, true);
      report.invalid++;
      continue;
    }

    try {
      const ref = await deps.slack.send(
        { channel: "slack", channelId: payload.data.channel, ...(payload.data.threadTs ? { threadTs: payload.data.threadTs } : {}) },
        { text: payload.data.text, dedupeKey: row.dedupeKey },
      );
      await markOutboxSent(row.id, { channel: ref.channel, conversation: ref.conversation, id: ref.id });
      report.sent++;
    } catch (e) {
      const dead = row.attempts >= row.maxAttempts;
      // Error text only (Slack error codes, HTTP status). Never the payload or a token.
      await failOutbox(row.id, e instanceof Error ? e.message : "send failed", backoffSeconds(row.attempts), dead);
      if (dead) report.dead++;
      else report.failed++;
    }
  }
  return report;
}

/** Runs every minute, and on demand when something is enqueued. One at a time. */
export function createOutboxFunction(client: Inngest, deps: () => Promise<DispatchDeps>) {
  return client.createFunction(
    {
      id: "outbox-dispatch",
      name: "Outbox dispatcher",
      triggers: [{ cron: "* * * * *" }, { event: OUTBOX_DISPATCH_EVENT }],
      concurrency: { limit: 1 },
      retries: 0, // each row carries its own retry schedule
    },
    async ({ step }) => step.run("dispatch", async () => dispatchOutbox(await deps())),
  );
}
