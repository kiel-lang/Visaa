import { tool } from "ai";
import { z } from "zod";
import { parseOwnerConfig } from "../config/parse";
import { ownerConfigKind } from "../config/schemas";
import { effectKey, type ToolContext } from "./context";

/**
 * Propose a change to owner configuration as a pull request. Only owner-config
 * paths are accepted and every file must parse. The gatekeeper decides the lane;
 * a tainted run always produces a tainted PR.
 */
export function proposeChangeTool(ctx: ToolContext) {
  return tool({
    description:
      "Propose a change to your configuration (agents/<id>.yaml, playbooks/<id>.md, visaaa.permissions.json, visaaa.packs.json, visaaa.telemetry.json). Opens a pull request for review; nothing changes until it is approved.",
    inputSchema: z.object({
      title: z.string().min(1).max(120),
      summary: z.string().min(1).max(2000),
      files: z
        .array(z.object({ path: z.string().min(1).max(200), content: z.string().max(64 * 1024) }))
        .min(1)
        .max(20),
    }),
    execute: async ({ title, summary, files }) => {
      await ctx.guard.assertCapability("propose-change");
      const paths = new Set<string>();
      for (const f of files) {
        const kind = ownerConfigKind(f.path);
        if (!kind) return ctx.guard.deny("propose-change", `${f.path} is not an owner configuration file`, f.path);
        if (paths.has(f.path)) throw new Error(`${f.path} appears twice`);
        paths.add(f.path);
        const parsed = parseOwnerConfig(kind, f.content, f.path);
        if (!parsed.ok) throw new Error(`invalid configuration: ${parsed.error}`);
      }
      const pr = await ctx.deps.openPr({
        agentId: ctx.agent.id,
        runId: ctx.run.runId,
        dedupeKey: effectKey(ctx.run, "propose_change"),
        title,
        summary,
        files,
        tainted: ctx.run.tainted,
        taintReasons: [...ctx.run.taintReasons],
      });
      ctx.run.prs.push({ ...pr, tainted: ctx.run.tainted });
      return { opened: true, number: pr.number, url: pr.url, tainted: ctx.run.tainted };
    },
  });
}
