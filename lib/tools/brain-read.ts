import { tool } from "ai";
import { z } from "zod";
import type { ToolContext } from "./context";

/** Read one of the brain sections the agent's config lists. */
export function brainReadTool(ctx: ToolContext) {
  const sections = ctx.agent.brain;
  return tool({
    description: `Read a section of the business knowledge base. Sections you may read: ${sections.join(", ")}.`,
    inputSchema: z.object({ section: z.string().min(1).max(48) }),
    execute: async ({ section }) => {
      await ctx.guard.assertBrainSection(section);
      const text = await ctx.deps.brain.readSection({ agentId: ctx.agent.id, section });
      return text === null ? { section, found: false as const } : { section, found: true as const, text };
    },
  });
}
