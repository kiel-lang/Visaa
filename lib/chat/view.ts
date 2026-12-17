import { isToolUIPart, type UIMessage } from "ai";
import { BRAIN_SECTIONS, progress, type Fact } from "../interview/sections";

/** Pure helpers for rendering the console chat. No server imports: the client bundle uses them. */

export const TOPIC_TOTAL = BRAIN_SECTIONS.length;

export function topicsCovered(facts: Fact[]): number {
  return progress(facts).covered.length;
}

/** One plain-words line for a tool call, or null when there is nothing worth showing. */
export function describeToolPart(part: UIMessage["parts"][number]): string | null {
  if (!isToolUIPart(part)) return null;
  const name = part.type.slice("tool-".length);
  if (part.state === "output-error") return "Something didn't work there. You can ask me to try again.";
  if (part.state !== "output-available") return name === "propose_agent" ? "Preparing your first agent…" : null;
  const out = (part.output ?? {}) as Record<string, unknown>;
  if (name === "save_fact") return typeof out.saved === "string" ? `Saved: ${out.saved.split("/")[0]}` : null;
  if (name === "suggest_agents") return "I looked up starter agents for you.";
  if (name === "propose_agent") {
    if (out.ok === true) return "I've prepared your first agent. Approve it in your Inbox.";
    return typeof out.reason === "string" ? out.reason : "I couldn't prepare the agent yet.";
  }
  return null;
}

/** Topics covered according to the latest save_fact result in the conversation, else the fallback. */
export function topicsFromMessages(messages: UIMessage[], fallback: number): number {
  for (const m of messages.toReversed()) {
    for (const p of m.parts.toReversed()) {
      if (isToolUIPart(p) && p.type === "tool-save_fact" && p.state === "output-available") {
        const pct = (p.output as { percent?: unknown } | undefined)?.percent;
        if (typeof pct === "number") return Math.round((pct / 100) * TOPIC_TOTAL);
      }
    }
  }
  return fallback;
}
