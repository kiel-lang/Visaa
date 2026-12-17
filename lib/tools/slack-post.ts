import { tool } from "ai";
import { z } from "zod";
import { effectKey, type ToolContext } from "./context";

/** Queue a Slack message in an allowed channel. Never posts directly: the outbox delivers it. */
export function slackPostTool(ctx: ToolContext) {
  const channels = ctx.agent.capabilities["slack.post"]?.channels ?? [];
  return tool({
    description: `Post a message to Slack. Allowed channels: ${channels.join(", ")}. Any other channel is refused.`,
    // The channel is a free string on purpose: the schema is a hint to the
    // model, the guard is the enforcement, and a refusal is audited.
    inputSchema: z.object({
      channel: z.string().min(1).max(81).describe("Channel name including #"),
      text: z.string().min(1).max(4000),
    }),
    execute: async ({ channel, text }) => {
      await ctx.guard.assertSlackChannel(channel);
      const queued = await ctx.deps.outbox.enqueue({
        dedupeKey: effectKey(ctx.run, "slack_post"),
        agentId: ctx.agent.id,
        runId: ctx.run.runId,
        kind: "slack.post",
        payload: { channel, text },
      });
      return { queued: true, id: queued.id, duplicate: queued.duplicate };
    },
  });
}
