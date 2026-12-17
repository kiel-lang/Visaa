import { z } from "zod";

/**
 * The business brain is a set of sections the owner fills in by talking to
 * the setup interviewer. Facts are stored in brain_facts (never in Git) and
 * agents list which sections they may read.
 */
export type BrainSection = {
  id: string;
  title: string;
  /** What the interviewer is trying to learn, in plain words. */
  goal: string;
  /** Opening question, phrased for a non-technical owner. */
  ask: string;
  /** Fact keys that must be present for the section to count as covered. */
  required: string[];
};

export const BRAIN_SECTIONS: readonly BrainSection[] = [
  {
    id: "overview",
    title: "Your business",
    goal: "What the business is, what it sells, and to whom, in a sentence or two.",
    ask: "In a sentence or two, what does your business do, and who is it for?",
    required: ["summary", "offer"],
  },
  {
    id: "customers",
    title: "Your customers",
    goal: "Who buys, why they buy, and the questions they ask most.",
    ask: "Who are your best customers, and what do they usually ask you?",
    required: ["who"],
  },
  {
    id: "voice",
    title: "How you sound",
    goal: "Tone, words to use and avoid, and an example of writing the owner likes.",
    ask: "How should messages from your business sound? Any words you love or never want used?",
    required: ["tone"],
  },
  {
    id: "priorities",
    title: "What matters now",
    goal: "This quarter's goals and the numbers the owner watches.",
    ask: "What are you trying to get done in the next three months, and which numbers do you watch?",
    required: ["goals"],
  },
  {
    id: "tools",
    title: "Your tools",
    goal: "Which tools the business runs on (email, store, payments, chat, spreadsheets).",
    ask: "Which tools do you use every week? For example email, a store, Slack or spreadsheets.",
    required: ["list"],
  },
  {
    id: "first-job",
    title: "First job for your agent",
    goal: "The one repetitive task the owner most wants off their plate.",
    ask: "If an assistant could take one recurring task off your plate starting tomorrow, what would it be?",
    required: ["task"],
  },
] as const;

export const SectionIdSchema = z.enum(BRAIN_SECTIONS.map((s) => s.id) as [string, ...string[]]);
export const FactKeySchema = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
/** Facts are short text the owner said or confirmed; documents go to brain_documents. */
export const FactValueSchema = z.string().trim().min(1).max(2000);

export type Fact = { section: string; key: string; value: string };

export type InterviewProgress = {
  covered: string[];
  /** The next section to ask about, or null when the interview is complete. */
  next: BrainSection | null;
  percent: number;
};

export function progress(facts: Fact[]): InterviewProgress {
  const have = new Set(facts.filter((f) => f.value.trim()).map((f) => `${f.section}/${f.key}`));
  const covered = BRAIN_SECTIONS.filter((s) => s.required.every((k) => have.has(`${s.id}/${k}`))).map((s) => s.id);
  const next = BRAIN_SECTIONS.find((s) => !covered.includes(s.id)) ?? null;
  return { covered, next, percent: Math.round((covered.length / BRAIN_SECTIONS.length) * 100) };
}
