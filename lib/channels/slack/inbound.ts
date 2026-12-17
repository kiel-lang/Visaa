import { z } from "zod";
import type { InboundMessage, OwnerRef } from "../types";

export const SlackMessageEvent = z.looseObject({
  type: z.string(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  subtype: z.string().optional(),
  text: z.string().optional(),
  channel: z.string().optional(),
  ts: z.string().optional(),
  thread_ts: z.string().optional(),
});

/**
 * Normalize a Slack message event for the run worker. `trusted` is true only
 * when `resolveOwner` matched the sender to an owner in the same workspace.
 * Bot messages and edits are dropped (returns null).
 */
export async function normalizeSlackMessage(
  raw: unknown,
  ctx: { teamId?: string; resolveOwner: (teamId: string | undefined, slackUserId: string) => Promise<OwnerRef | null> },
): Promise<InboundMessage | null> {
  const e = SlackMessageEvent.parse(raw);
  if (e.bot_id || e.subtype || !e.user || !e.channel || e.text === undefined) return null;
  const owner = await ctx.resolveOwner(ctx.teamId, e.user);
  return {
    channel: "slack",
    ...(owner ? { owner } : {}),
    text: e.text,
    threadRef: `${e.channel}:${e.thread_ts ?? e.ts ?? ""}`,
    trusted: owner !== null,
  };
}
