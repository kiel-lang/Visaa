import type { ToolSet } from "ai";
import type { CapabilityKey } from "../config/schemas";
import { brainReadTool } from "./brain-read";
import type { ToolContext } from "./context";
import { consolePostTool } from "./console-post";
import { emailDraftTool } from "./email-draft";
import { proposeChangeTool } from "./propose-change";
import { slackPostTool } from "./slack-post";
import { webFetchTool } from "./web-fetch";

export type { RunState, ToolContext } from "./context";

/** The vetted tool set and the capability each one needs. */
export const TOOL_CAPABILITY = {
  slack_post: "slack.post",
  console_post: "console.post",
  email_draft: "email.draft",
  web_fetch: "web.fetch",
  brain_read: "brain.read",
  propose_change: "propose-change",
} as const satisfies Record<string, CapabilityKey>;

export type ToolName = keyof typeof TOOL_CAPABILITY;

const FACTORIES: Record<ToolName, (ctx: ToolContext) => ToolSet[string]> = {
  slack_post: slackPostTool,
  console_post: consolePostTool,
  email_draft: emailDraftTool,
  web_fetch: webFetchTool,
  brain_read: brainReadTool,
  propose_change: proposeChangeTool,
};

/**
 * Build only the tools this agent may use: the agent and the install ceiling
 * must both hold the capability. The model never sees any other tool.
 */
export function buildTools(ctx: ToolContext): ToolSet {
  const tools: ToolSet = {};
  for (const name of Object.keys(FACTORIES) as ToolName[]) {
    if (!ctx.guard.holds(TOOL_CAPABILITY[name])) continue;
    if (name === "brain_read" && ctx.agent.brain.length === 0) continue;
    tools[name] = FACTORIES[name](ctx);
  }
  return tools;
}
