import type { AgentConfig } from "../config/schemas";
import type { Guard } from "../agents/capabilities";
import type { AgentDeps } from "../agents/deps";

/** Mutable state of one run that tools read and update. */
export type RunState = {
  runId: string;
  /** One per trigger occurrence; stable across retries of the same occurrence. */
  dedupeKey: string;
  /** Side effects per tool so far, for idempotency keys. */
  effects: Record<string, number>;
  /** True once the run has seen untrusted input. Never goes back to false. */
  tainted: boolean;
  taintReasons: string[];
  prs: { number: number; url: string; tainted: boolean }[];
};

export type ToolContext = {
  agent: AgentConfig;
  guard: Guard;
  deps: AgentDeps;
  run: RunState;
};

export function taint(run: RunState, reason: string): void {
  run.tainted = true;
  if (!run.taintReasons.includes(reason)) run.taintReasons.push(reason);
}

/**
 * Idempotency key for the n-th side effect of a tool in this occurrence.
 * Keyed on the occurrence, not the run id, so a retried step that repeats the
 * same effect is deduplicated by the outbox instead of posting twice.
 */
export function effectKey(run: RunState, tool: string): string {
  const n = (run.effects[tool] = (run.effects[tool] ?? 0) + 1);
  return `${run.dedupeKey}:${tool}:${n}`;
}
