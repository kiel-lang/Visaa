import type { UIMessage } from "ai";
import { BRAIN_SECTIONS } from "../interview/sections";

/** The interviewer's first message. Deterministic, so an empty conversation needs no model call. */
export const OPENING_ID = "opening";

export function openingMessage(): UIMessage {
  const text = `Hi! I'm here to get to know your business, so your first assistant can be genuinely useful. It takes a few minutes, and you can stop any time. ${BRAIN_SECTIONS[0]!.ask}`;
  return { id: OPENING_ID, role: "assistant", parts: [{ type: "text", text }] };
}
