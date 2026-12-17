import { experimental_decide } from "ai";
import { resolveModel } from "./router";
import type { Difficulty, RoutingTable, Task } from "./schema";

/**
 * Tasks a free-form chat message can be routed to. Image, decide and review
 * are never picked from chat: they are only chosen by code.
 */
export const CHAT_ROUTABLE = {
  chat: "General conversation, quick questions, status checks",
  "write.brand": "Write or rewrite longer on-brand copy: product pages, emails, posts",
  "write.short": "Short copy: a headline, subject line, caption, alt text",
  extract: "Pull specific facts or fields out of text the owner pasted or linked",
  classify: "Sort, label or triage a list of things",
  "agent.tools": "Do something: look things up, change settings, run several steps",
  vision: "Look at an image or screenshot the owner shared",
  "long-context": "Work through a very long document or many documents at once",
} as const satisfies Partial<Record<Task, string>>;

type ChatTask = keyof typeof CHAT_ROUTABLE;

const DIFFICULTY_LEVELS = [
  "Easy: a short, routine answer",
  "Normal: some judgment or a few steps",
  "Hard: careful reasoning, high stakes, or many steps",
];

/** Below this confidence in the task choice, fall back to the generalist route. */
export const MIN_TASK_CONFIDENCE = 0.5;

export type ChatRoute = {
  task: ChatTask;
  difficulty: Difficulty;
  /** Probability of the chosen task, when the decision model reports one. */
  confidence: number | null;
  reason: "classified" | "low-confidence" | "classifier-failed";
};

/**
 * Turn a decision result into a route. Pure, so the policy is testable
 * without a network call:
 * - unknown or low-confidence task → "chat", one difficulty step harder
 *   (an unsure router should spend a little more, not less)
 * - score in [0, 2] → easy / normal / hard by rounding
 */
export function routeFromDecision(answers: {
  task?: { choice?: string; probabilities?: Record<string, number> };
  difficulty?: { score?: number };
}): ChatRoute {
  const score = answers.difficulty?.score;
  const base: Difficulty =
    typeof score === "number" && Number.isFinite(score) ? (["easy", "normal", "hard"] as const)[clamp(Math.round(score), 0, 2)] : "normal";

  const choice = answers.task?.choice;
  const known = choice !== undefined && Object.hasOwn(CHAT_ROUTABLE, choice);
  const confidence = known ? (answers.task?.probabilities?.[choice] ?? null) : null;

  if (!known || (confidence !== null && confidence < MIN_TASK_CONFIDENCE)) {
    return { task: "chat", difficulty: harder(base), confidence, reason: "low-confidence" };
  }
  return { task: choice as ChatTask, difficulty: base, confidence, reason: "classified" };
}

/**
 * Classify one owner message with the table's "decide" model. Never throws:
 * if the classifier is down, the message goes to the generalist route.
 */
export async function classifyChat(args: {
  table: RoutingTable;
  message: string;
  decide?: typeof experimental_decide;
}): Promise<ChatRoute> {
  const decide = args.decide ?? experimental_decide;
  const { model } = resolveModel({ table: args.table, task: "decide" });
  try {
    const result = await decide({
      model,
      // Only the message: no brain, no history. Keeps the classifier cheap and blind.
      state: { message: args.message.slice(0, 4000) },
      questions: {
        task: {
          type: "choice",
          instructions: "What kind of work does this message ask for?",
          criteria: CHAT_ROUTABLE,
        },
        difficulty: {
          type: "score",
          instructions: "How demanding is this request?",
          criteria: DIFFICULTY_LEVELS,
        },
      },
    });
    return routeFromDecision(result.answers as Parameters<typeof routeFromDecision>[0]);
  } catch {
    return { task: "chat", difficulty: "normal", confidence: null, reason: "classifier-failed" };
  }
}

function harder(d: Difficulty): Difficulty {
  return d === "easy" ? "normal" : "hard";
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}
