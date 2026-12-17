import type { Difficulty, ModelPins, RoutingTable, Task } from "./schema";

export type ResolvedModel = {
  task: Task;
  difficulty: Difficulty;
  /** Primary gateway model id. */
  model: string;
  /** Ordered fallbacks, tried by the gateway if the primary fails. */
  fallbacks: string[];
  /** True when an owner pin chose the primary. */
  pinned: boolean;
  /** Spread into a generateText/streamText call. */
  providerOptions: { gateway: { models: string[] } };
};

/**
 * Pick the model for one call. Pure and deterministic: same table, task,
 * difficulty and pins always give the same answer.
 *
 * Order: owner pin (if any), then the difficulty-specific list (if the task
 * has one), then the task's normal candidates. Duplicates are dropped.
 */
export function resolveModel(args: {
  table: RoutingTable;
  task: Task;
  difficulty?: Difficulty;
  pins?: ModelPins;
}): ResolvedModel {
  const { table, task, pins } = args;
  const difficulty = args.difficulty ?? "normal";
  const route = table.tasks[task];
  if (!route) throw new Error(`routing table has no task "${task}"`);

  const byDifficulty =
    difficulty === "hard" ? route.hardCandidates : difficulty === "easy" ? route.easyCandidates : undefined;

  const pin = pins?.[task];
  const ordered = dedupe([...(pin ? [pin] : []), ...(byDifficulty ?? []), ...route.candidates]);
  const [model, ...fallbacks] = ordered;

  return {
    task,
    difficulty,
    model,
    fallbacks,
    pinned: Boolean(pin),
    providerOptions: { gateway: { models: fallbacks } },
  };
}

function dedupe(ids: string[]): string[] {
  return [...new Set(ids)];
}
