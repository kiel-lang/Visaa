import { tool } from "ai";
import { z } from "zod";
import { effectKey, type ToolContext } from "./context";

/** Queue an update for the owner's web console (the Updates page). Never posts outside VISAAA. */
export function consolePostTool(ctx: ToolContext) {
  return tool({
    description: "Post an update to the owner's Updates page in the web console. Plain text only.",
    inputSchema: z.object({
      title: z.string().min(1).max(120).optional().describe("Short headline"),
      text: z.string().min(1).max(8000),
    }),
    execute: async ({ title, text }) => {
      await ctx.guard.assertCapability("console.post");
      const queued = await ctx.deps.outbox.enqueue({
        dedupeKey: effectKey(ctx.run, "console_post"),
        agentId: ctx.agent.id,
        runId: ctx.run.runId,
        kind: "console.post",
        payload: { ...(title ? { title } : {}), text },
      });
      return { queued: true, id: queued.id, duplicate: queued.duplicate };
    },
  });
}
