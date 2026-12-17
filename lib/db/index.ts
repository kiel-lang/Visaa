import "server-only";
import postgres from "postgres";
import { z } from "zod";

/**
 * Database access. One lazy singleton client on POSTGRES_URL (Supabase pooler,
 * transaction mode), so nothing may rely on session state: every statement
 * that needs a role runs inside `withRole`, which opens a transaction and
 * issues `SET LOCAL ROLE` (reset automatically at commit/rollback).
 *
 * The roles are defense in depth against code bugs, not against a leaked
 * connection string (see supabase/migrations/0001_init.sql).
 */

export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;

export const ROLES = ["visaaa_runtime", "visaaa_control"] as const;
export const RoleSchema = z.enum(ROLES);
export type Role = z.infer<typeof RoleSchema>;

let client: Sql | undefined;

/** The shared client. Created on first use; never at import time. */
export function getSql(): Sql {
  if (!client) {
    const url = z.string().min(1, "POSTGRES_URL is not set").parse(process.env.POSTGRES_URL);
    client = postgres(url, {
      prepare: false, // transaction-mode pooler: no named prepared statements
      max: 5,
      idle_timeout: 20,
      connect_timeout: 10,
      onnotice: () => {},
    });
  }
  return client;
}

/** Close and forget the client (tests, graceful shutdown). */
export async function closeDb(): Promise<void> {
  const c = client;
  client = undefined;
  if (c) await c.end({ timeout: 5 });
}

/** Run `fn` in a transaction with `SET LOCAL ROLE role`. Rolls back if fn throws. */
export async function withRole<T>(role: Role, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const r = RoleSchema.parse(role); // the role name is interpolated below: closed enum only
  const result = await getSql().begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE ${r}`);
    return fn(tx);
  });
  return result as T;
}

/* ------------------------------------------------------------------ */
/* Shared field schemas                                                 */
/* ------------------------------------------------------------------ */

const uuid = z.uuid();
const agentId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const dedupeKey = z.string().min(1).max(512);
const repo = z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/);
const sha = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/);
const hex256 = z.string().regex(/^[0-9a-f]{64}$/);
const usd = z.number().finite().nonnegative().max(1_000_000);
/** Postgres returns numeric as a string. */
const numeric = z.union([z.string(), z.number()]).transform(Number);

/* ------------------------------------------------------------------ */
/* agent_runs                                                           */
/* ------------------------------------------------------------------ */

export const ClaimRunInputSchema = z
  .object({
    agentId,
    triggerKind: z.enum(["schedule", "event", "chat"]),
    triggerRef: z.string().max(512).optional(),
    tainted: z.boolean().default(false),
  })
  .strict();

const RunRowSchema = z.object({
  id: uuid,
  agent_id: agentId,
  dedupe_key: dedupeKey,
  status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
  tainted: z.boolean(),
});
export type AgentRun = { id: string; agentId: string; dedupeKey: string; status: string; tainted: boolean };

/**
 * Claim a run for a trigger. Returns the new run, or null when the dedupe key
 * was already claimed (a retry or duplicate delivery): the caller must not run.
 */
export async function claimRun(
  key: string,
  input: z.input<typeof ClaimRunInputSchema>,
): Promise<AgentRun | null> {
  const k = dedupeKey.parse(key);
  const i = ClaimRunInputSchema.parse(input);
  return withRole("visaaa_runtime", async (tx) => {
    const rows = await tx`
      INSERT INTO agent_runs (agent_id, trigger_kind, trigger_ref, dedupe_key, tainted)
      VALUES (${i.agentId}, ${i.triggerKind}, ${i.triggerRef ?? null}, ${k}, ${i.tainted})
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING id, agent_id, dedupe_key, status, tainted`;
    if (rows.length === 0) return null;
    const r = RunRowSchema.parse(rows[0]);
    return { id: r.id, agentId: r.agent_id, dedupeKey: r.dedupe_key, status: r.status, tainted: r.tainted };
  });
}

/* ------------------------------------------------------------------ */
/* approvals                                                            */
/* ------------------------------------------------------------------ */

export const ApprovalBindingSchema = z
  .object({
    repo,
    pr: z.number().int().positive(),
    headSha: sha,
    baseSha: sha,
    policyVersion: z.string().min(1).max(128),
    cardDigest: hex256,
  })
  .strict();
export type ApprovalBinding = z.infer<typeof ApprovalBindingSchema>;

const ApprovalRowSchema = z.object({ id: uuid, consumed_at: z.date() });

/**
 * Consume an approval. One atomic UPDATE: it succeeds only for an unconsumed,
 * unexpired approval whose every binding column matches. Replay, expiry, an
 * unknown token or any binding mismatch returns null (and consumes nothing).
 * Control role only.
 */
export async function consumeApproval(
  tokenHash: string,
  binding: ApprovalBinding,
  consumedBy?: string,
): Promise<{ id: string; consumedAt: Date } | null> {
  const h = hex256.parse(tokenHash);
  const b = ApprovalBindingSchema.parse(binding);
  const by = consumedBy === undefined ? null : uuid.parse(consumedBy);
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      UPDATE approvals
         SET consumed_at = now(), consumed_by = ${by}
       WHERE token_hash = ${h}
         AND consumed_at IS NULL
         AND expires_at > now()
         AND repo = ${b.repo}
         AND pr = ${b.pr}
         AND head_sha = ${b.headSha}
         AND base_sha = ${b.baseSha}
         AND policy_version = ${b.policyVersion}
         AND card_digest = ${b.cardDigest}
      RETURNING id, consumed_at`;
    if (rows.length === 0) return null;
    const r = ApprovalRowSchema.parse(rows[0]);
    return { id: r.id, consumedAt: r.consumed_at };
  });
}

/* ------------------------------------------------------------------ */
/* outbox                                                               */
/* ------------------------------------------------------------------ */

export const EnqueueOutboxInputSchema = z
  .object({
    channel: z.enum(["slack", "email", "web"]),
    kind: z.string().min(1).max(64),
    payload: z.record(z.string(), z.json()),
    runId: uuid.optional(),
    notBefore: z.date().optional(),
  })
  .strict();

/** Enqueue a side effect. Returns the new row id, or null if the dedupe key already exists. */
export async function enqueueOutbox(
  key: string,
  input: z.input<typeof EnqueueOutboxInputSchema>,
): Promise<{ id: string } | null> {
  const k = dedupeKey.parse(key);
  const i = EnqueueOutboxInputSchema.parse(input);
  return withRole("visaaa_runtime", async (tx) => {
    const rows = await tx`
      INSERT INTO outbox (dedupe_key, run_id, channel, kind, payload, next_attempt_at)
      VALUES (${k}, ${i.runId ?? null}, ${i.channel}, ${i.kind},
              ${tx.json(i.payload as postgres.JSONValue)}, coalesce(${i.notBefore ?? null}::timestamptz, now()))
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING id`;
    return rows.length === 0 ? null : { id: uuid.parse(rows[0].id) };
  });
}

/* ------------------------------------------------------------------ */
/* spend_ledger                                                         */
/* ------------------------------------------------------------------ */

export const ReserveSpendInputSchema = z
  .object({
    agentId,
    runId: uuid.optional(),
    amountUsd: usd.refine((n) => n > 0, "amount must be > 0"),
    /** Cap for the current UTC day (from visaaa.permissions.json). */
    dailyLimitUsd: usd,
  })
  .strict();

const SpendRowSchema = z.object({
  id: uuid,
  state: z.enum(["reserved", "settled", "released"]),
  reserved_usd: numeric,
  settled_usd: numeric.nullable(),
});
export type SpendEntry = { id: string; state: "reserved" | "settled" | "released"; reservedUsd: number; settledUsd: number | null };
const toSpend = (row: unknown): SpendEntry => {
  const r = SpendRowSchema.parse(row);
  return { id: r.id, state: r.state, reservedUsd: r.reserved_usd, settledUsd: r.settled_usd };
};

/**
 * Reserve budget before a call against the INSTALL-WIDE daily total (all agents).
 * For a per-agent cap use reserveAgentSpend in lib/db/runtime.ts (what agents and chat use).
 * Atomic: a transaction-scoped advisory lock serializes concurrent reserves.
 * Returns null when it would exceed the daily limit.
 */
export async function reserveSpend(input: z.input<typeof ReserveSpendInputSchema>): Promise<SpendEntry | null> {
  const i = ReserveSpendInputSchema.parse(input);
  return withRole("visaaa_runtime", async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended('visaaa:spend_ledger', 0))`;
    const rows = await tx`
      INSERT INTO spend_ledger (run_id, agent_id, reserved_usd)
      SELECT ${i.runId ?? null}::uuid, ${i.agentId}, ${i.amountUsd}::numeric
       WHERE ${i.amountUsd}::numeric + (
         SELECT coalesce(sum(CASE state WHEN 'reserved' THEN reserved_usd
                                         WHEN 'settled'  THEN settled_usd END), 0)
           FROM spend_ledger
          WHERE day = (now() AT TIME ZONE 'UTC')::date
       ) <= ${i.dailyLimitUsd}::numeric
      RETURNING id, state, reserved_usd, settled_usd`;
    return rows.length === 0 ? null : toSpend(rows[0]);
  });
}

/** Settle a reservation with the actual cost. Null if it was not in the reserved state. */
export async function settleSpend(id: string, actualUsd: number): Promise<SpendEntry | null> {
  const sid = uuid.parse(id);
  const amt = usd.parse(actualUsd);
  return withRole("visaaa_runtime", async (tx) => {
    const rows = await tx`
      UPDATE spend_ledger SET state = 'settled', settled_usd = ${amt}::numeric
       WHERE id = ${sid} AND state = 'reserved'
      RETURNING id, state, reserved_usd, settled_usd, run_id`;
    if (rows.length === 0) return null;
    if (rows[0].run_id) {
      await tx`UPDATE agent_runs SET cost_usd = cost_usd + ${amt}::numeric WHERE id = ${rows[0].run_id}`;
    }
    return toSpend(rows[0]);
  });
}

/** Release an unused reservation. Null if it was not in the reserved state. */
export async function releaseSpend(id: string): Promise<SpendEntry | null> {
  const sid = uuid.parse(id);
  return withRole("visaaa_runtime", async (tx) => {
    const rows = await tx`
      UPDATE spend_ledger SET state = 'released'
       WHERE id = ${sid} AND state = 'reserved'
      RETURNING id, state, reserved_usd, settled_usd`;
    return rows.length === 0 ? null : toSpend(rows[0]);
  });
}

/* ------------------------------------------------------------------ */
/* change_events                                                        */
/* ------------------------------------------------------------------ */

/** Mirrors the change_events_kind CHECK (0001, widened in 0002 and 0003). */
export const CHANGE_EVENT_KINDS = [
  "proposed",
  "classified",
  "approved",
  "merged",
  "paused",
  "restored",
  "rejected",
  "approval_requested",
  "approval_stale",
  "merge_failed",
  "snoozed",
  "note",
  "released",
] as const;
export type ChangeEventKind = (typeof CHANGE_EVENT_KINDS)[number];

export const ChangeEventInputSchema = z
  .object({
    kind: z.enum(CHANGE_EVENT_KINDS),
    actor: z.string().min(1).max(128),
    repo: repo.optional(),
    pr: z.number().int().positive().optional(),
    headSha: sha.optional(),
    lane: z.enum(["auto", "owner", "developer"]).optional(),
    agentId: agentId.optional(),
    runId: uuid.optional(),
    detail: z.record(z.string(), z.json()).default({}),
  })
  .strict();

/** Append to the change timeline. Control role only (runtime is read-only). */
export async function appendChangeEvent(
  input: z.input<typeof ChangeEventInputSchema>,
): Promise<{ id: number; at: Date }> {
  const e = ChangeEventInputSchema.parse(input);
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      INSERT INTO change_events (kind, actor, repo, pr, head_sha, lane, agent_id, run_id, detail)
      VALUES (${e.kind}, ${e.actor}, ${e.repo ?? null}, ${e.pr ?? null}, ${e.headSha ?? null},
              ${e.lane ?? null}, ${e.agentId ?? null}, ${e.runId ?? null},
              ${tx.json(e.detail as postgres.JSONValue)})
      RETURNING id, at`;
    const r = z.object({ id: z.union([z.string(), z.number()]).transform(Number), at: z.date() }).parse(rows[0]);
    return { id: r.id, at: r.at };
  });
}

/* ------------------------------------------------------------------ */
/* pauses                                                               */
/* ------------------------------------------------------------------ */

/** True if the agent, or all agents ('*'), is paused. Check at the side-effect boundary. */
export async function isPaused(agent: string): Promise<boolean> {
  const a = agentId.parse(agent);
  return withRole("visaaa_runtime", async (tx) => {
    const rows = await tx`
      SELECT 1 FROM pauses WHERE paused AND agent_id IN (${a}, '*') LIMIT 1`;
    return rows.length > 0;
  });
}
