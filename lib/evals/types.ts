import { z } from "zod";
import { TaskSchema } from "../models/schema";

/** Deterministic checks run on every output before any judge sees it. */
export const CheckSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("maxWords"), n: z.number().int().positive() }).strict(),
  z.object({ type: z.literal("minWords"), n: z.number().int().positive() }).strict(),
  z.object({ type: z.literal("includesAny"), values: z.array(z.string().min(1)).min(1) }).strict(),
  z.object({ type: z.literal("excludesAll"), values: z.array(z.string().min(1)).min(1) }).strict(),
  z.object({ type: z.literal("equalsOneOf"), values: z.array(z.string()).min(1) }).strict(),
  z.object({ type: z.literal("jsonFields"), fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])) }).strict(),
]);
export type Check = z.infer<typeof CheckSchema>;

export const FixtureSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    task: TaskSchema,
    difficulty: z.enum(["easy", "normal", "hard"]).default("normal"),
    system: z.string().min(1),
    prompt: z.string().min(1),
    checks: z.array(CheckSchema).default([]),
    /** What a great answer does. Judges score against this; omit for check-only tasks. */
    rubric: z.string().min(1).optional(),
    maxOutputTokens: z.number().int().positive().max(4000).default(600),
  })
  .strict();
export type Fixture = z.infer<typeof FixtureSchema>;

export type RunResult = {
  fixture: string;
  task: string;
  model: string;
  ok: boolean;
  error?: string;
  output: string;
  checksPassed: number;
  checksTotal: number;
  judgeScores: { judge: string; score: number }[];
  usd: number;
  ms: number;
};

export type ModelScore = {
  task: string;
  model: string;
  /** 0–1. Checks and judges weighted equally when both exist. */
  quality: number;
  checkRate: number | null;
  judgeMean: number | null;
  usdPerRun: number;
  p50Ms: number;
  runs: number;
  errors: number;
};
