import { tool } from "ai";
import { z } from "zod";
import { emailDomain } from "../agents/capabilities";
import { effectKey, type ToolContext } from "./context";

/** Save an email draft for the owner to review. Drafting never sends. */
export function emailDraftTool(ctx: ToolContext) {
  return tool({
    description: "Save an email draft for the owner to review and send. This does not send anything.",
    inputSchema: z.object({
      to: z.array(z.string().max(254)).min(1).max(20),
      subject: z.string().min(1).max(200),
      body: z.string().min(1).max(20_000),
    }),
    execute: async ({ to, subject, body }) => {
      await ctx.guard.assertCapability("email.draft");
      const bad = to.filter((a) => emailDomain(a) === null);
      if (bad.length) throw new Error(`not valid email addresses: ${bad.join(", ")}`);
      const saved = await ctx.deps.drafts.save({
        agentId: ctx.agent.id,
        runId: ctx.run.runId,
        dedupeKey: effectKey(ctx.run, "email_draft"),
        to,
        subject,
        body,
      });
      return { saved: true, id: saved.id };
    },
  });
}
