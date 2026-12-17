import type { LanguageModel } from "ai";
import type { RoutingTable } from "../models/schema";
import type { CapabilityKey } from "../config/schemas";

/**
 * Everything the agent runtime needs from the outside world. The runtime
 * never talks to Postgres, Slack, GitHub or the network except through these,
 * so tests run with plain in-memory fakes and the DB layer can land separately.
 *
 * Every side effect is idempotent on a key the runtime supplies: a retried
 * Inngest step must not post twice or charge twice.
 */
export interface AgentDeps {
  /** Side effects: Slack posts and web console updates. The runtime never posts directly. */
  outbox: Outbox;
  /** Daily run counts and spend reservations (`agent_runs`, `spend_ledger`). */
  ledger: Ledger;
  /** True when the owner paused this agent (`pauses`). Checked before every side effect. */
  isPaused(agentId: string): Promise<boolean>;
  /** Append-only record of capability decisions. Must not throw for a denial to stand; failures are swallowed. */
  audit(entry: AuditEntry): Promise<void>;
  /** The owner's business knowledge (`brain_documents`). Only sections the agent lists are ever requested. */
  brain: Brain;
  /** Email drafts the owner reviews and sends. Drafting never sends. */
  drafts: Drafts;
  /** Opens a pull request touching owner-config paths only. The gatekeeper classifies it later. */
  openPr(request: PullRequestRequest): Promise<PullRequestRef>;
  /** Writes the `agent_runs` row for a finished, failed or denied run. */
  recordRun(record: RunRecord): Promise<void>;

  /** Optional overrides. Production leaves these unset. */
  /** Turn a gateway model id into a model. Default: the id string itself, which the AI SDK routes through the gateway. Tests inject a mock. */
  languageModel?: (gatewayId: string) => LanguageModel;
  /** Network fetch used by web_fetch. Default: global fetch. */
  fetch?: typeof fetch;
  /** Routing table. Default: the one shipped in config/models.routing.json. */
  routingTable?: RoutingTable;
  now?: () => Date;
  newId?: () => string;
}

export interface Outbox {
  /**
   * Queue a side effect. A second call with the same dedupeKey is a no-op
   * that returns the first entry's id with `duplicate: true`.
   */
  enqueue(item: OutboxItem): Promise<{ id: string; duplicate: boolean }>;
}

type OutboxBase = { dedupeKey: string; agentId: string; runId: string };

/** One variant per delivery path. `console.post` is read by the owner's web console (the Updates page). */
export type OutboxItem =
  | (OutboxBase & { kind: "slack.post"; payload: { channel: string; text: string } })
  | (OutboxBase & { kind: "console.post"; payload: { title?: string; text: string } });

export interface Ledger {
  /**
   * Count one run against the agent's daily limit, atomically.
   * - "ok": counted (or a retry of an attempt with this dedupeKey that did not finish; not counted twice)
   * - "limit": today's count already reached maxPerDay
   * - "duplicate": a run with this dedupeKey already finished; do nothing
   */
  reserveRun(args: { agentId: string; runId: string; dedupeKey: string; maxPerDay: number; day: string }): Promise<"ok" | "limit" | "duplicate">;
  /**
   * Reserve `usd` against the agent's daily budget, atomically: succeeds only
   * if reserved + settled spend for the day plus `usd` stays within usdPerDay.
   */
  reserveSpend(args: { agentId: string; runId: string; usd: number; usdPerDay: number; day: string }): Promise<{ ok: true; reservationId: string } | { ok: false }>;
  /** Replace a reservation with the actual cost (may be lower; 0 releases it). */
  settleSpend(args: { reservationId: string; usd: number }): Promise<void>;
}

export type AuditEntry = {
  at: string;
  agentId: string;
  runId: string;
  outcome: "allowed" | "denied";
  /** A capability key, or "paused" / "config" for checks not tied to one. */
  capability: CapabilityKey | "paused" | "config";
  /** Plain-language reason, shown to the owner. */
  reason: string;
  /** The value that was checked (channel, host, path), never content. */
  target?: string;
};

export interface Brain {
  /** Return a section's text, or null if it does not exist. */
  readSection(args: { agentId: string; section: string }): Promise<string | null>;
}

export interface Drafts {
  save(draft: { agentId: string; runId: string; dedupeKey: string; to: string[]; subject: string; body: string }): Promise<{ id: string }>;
}

export type PullRequestRequest = {
  agentId: string;
  runId: string;
  dedupeKey: string;
  title: string;
  summary: string;
  files: { path: string; content: string }[];
  /** True when the proposing run saw untrusted input. The gatekeeper then never uses the auto lane. */
  tainted: boolean;
  taintReasons: string[];
};

export type PullRequestRef = { number: number; url: string };

export type RunStatus = "succeeded" | "failed" | "denied" | "paused" | "disabled" | "duplicate";

export type RunRecord = {
  runId: string;
  agentId: string;
  dedupeKey: string;
  trigger: string;
  status: RunStatus;
  tainted: boolean;
  costUsd: number;
  /** False when the gateway did not report cost; costUsd is then the full reservation. */
  costKnown: boolean;
  model: string | null;
  startedAt: string;
  finishedAt: string;
  error?: string;
};

/** Default deps factory until the DB layer lands: refuse to run rather than run unguarded. */
export function unconfiguredDeps(): AgentDeps {
  throw new Error("agent runtime dependencies are not configured (see lib/agents/deps.ts)");
}
