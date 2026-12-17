import "server-only";
import type postgres from "postgres";
import { z } from "zod";
import { withRole } from "./index";

/**
 * Runtime-role queries behind the production AgentDeps (lib/agents/deps-db.ts):
 * run admission, per-agent spend, audit, brain, drafts, outbox and the run
 * record. Everything here runs as visaaa_runtime.
 */

const uuid = z.uuid();
const agentId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const dedupeKey = z.string().min(1).max(512);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isUuid = (s: string) => uuid.safeParse(s).success;

/** `${agentId}:${source}:${occurrence}` → trigger kind and ref (see lib/agents/run.ts dedupeKeyFor). */
export function triggerFromDedupeKey(agent: string, key: string): { kind: "schedule" | "event" | "chat"; ref: string | null } {
  const rest = key.startsWith(`${agent}:`) ? key.slice(agent.length + 1) : key;
  if (rest.startsWith("event:")) {
    const ev = rest.slice("event:".length).split(":")[0] ?? "";
    return { kind: "event", ref: ev.slice(0, 512) || null };
  }
  if (rest.startsWith("chat:")) return { kind: "chat", ref: null };
  return { kind: "schedule", ref: null };
}

/**
 * Count one run against the agent's daily limit. Serialized per agent with a
 * transaction-scoped advisory lock. Returns the agent_runs row id on "ok".
 * Runs that were refused (status cancelled) don't count against the limit.
 */
export async function reserveRunSlot(args: {
  agentId: string;
  runId: string;
  dedupeKey: string;
  maxPerDay: number;
  day: string;
}): Promise<{ result: "ok"; rowId: string } | { result: "limit" | "duplicate" }> {
  const a = agentId.parse(args.agentId);
  const k = dedupeKey.parse(args.dedupeKey);
  const d = day.parse(args.day);
  const max = z.number().int().nonnegative().parse(args.maxPerDay);
  const trig = triggerFromDedupeKey(a, k);
  return withRole("visaaa_runtime", async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"visaaa:runs:" + a}, 0))`;
    const existing = await tx`SELECT id, status FROM agent_runs WHERE dedupe_key = ${k}`;
    if (existing.length > 0) {
      const row = z.object({ id: uuid, status: z.string() }).parse(existing[0]);
      if (row.status === "queued" || row.status === "running") {
        await tx`UPDATE agent_runs SET status = 'running', started_at = coalesce(started_at, now()) WHERE id = ${row.id}`;
        return { result: "ok", rowId: row.id };
      }
      return { result: "duplicate" };
    }
    const [{ n }] = await tx`
      SELECT count(*)::int AS n FROM agent_runs
       WHERE agent_id = ${a}
         AND (created_at AT TIME ZONE 'UTC')::date = ${d}::date
         AND status <> 'cancelled'`;
    if (Number(n) >= max) return { result: "limit" };
    const rows = await tx`
      INSERT INTO agent_runs (id, agent_id, trigger_kind, trigger_ref, dedupe_key, status, started_at)
      VALUES (coalesce(${isUuid(args.runId) ? args.runId : null}::uuid, gen_random_uuid()), ${a}, ${trig.kind}, ${trig.ref}, ${k}, 'running', now())
      RETURNING id`;
    return { result: "ok", rowId: uuid.parse(rows[0].id) };
  });
}

/** Reserve spend against one agent's daily budget, atomically. */
export async function reserveAgentSpend(args: {
  agentId: string;
  runRowId: string | null;
  usd: number;
  usdPerDay: number;
  day: string;
}): Promise<{ id: string } | null> {
  const a = agentId.parse(args.agentId);
  const d = day.parse(args.day);
  const amt = z.number().finite().positive().max(1_000_000).parse(args.usd);
  const cap = z.number().finite().nonnegative().max(1_000_000).parse(args.usdPerDay);
  const run = args.runRowId && isUuid(args.runRowId) ? args.runRowId : null;
  return withRole("visaaa_runtime", async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"visaaa:spend:" + a}, 0))`;
    const rows = await tx`
      INSERT INTO spend_ledger (run_id, agent_id, day, reserved_usd)
      SELECT (SELECT id FROM agent_runs WHERE id = ${run}::uuid), ${a}, ${d}::date, ${amt}::numeric
       WHERE ${amt}::numeric + (
         SELECT coalesce(sum(CASE state WHEN 'reserved' THEN reserved_usd WHEN 'settled' THEN settled_usd END), 0)
           FROM spend_ledger WHERE agent_id = ${a} AND day = ${d}::date
       ) <= ${cap}::numeric
      RETURNING id`;
    return rows.length === 0 ? null : { id: uuid.parse(rows[0].id) };
  });
}

export type AuditRow = {
  at: string;
  agentId: string;
  runId: string;
  outcome: "allowed" | "denied";
  capability: string;
  reason: string;
  target?: string;
};

export async function insertAudit(e: AuditRow): Promise<void> {
  const a = agentId.parse(e.agentId);
  await withRole("visaaa_runtime", async (tx) => {
    await tx`
      INSERT INTO audit_log (at, agent_id, run_id, outcome, capability, reason, target)
      VALUES (${new Date(e.at)}, ${a}, ${e.runId.slice(0, 128)}, ${e.outcome}, ${e.capability.slice(0, 64)},
              ${e.reason.slice(0, 1000)}, ${e.target?.slice(0, 300) ?? null})`;
  });
}

/**
 * A brain section as text: documents (by title) then facts (by key), or null
 * when the section is empty.
 */
export async function readBrainSection(section: string): Promise<string | null> {
  const s = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).safeParse(section);
  if (!s.success) return null;
  return withRole("visaaa_runtime", async (tx) => {
    const docs = await tx`SELECT title, body FROM brain_documents WHERE section = ${s.data} ORDER BY title`;
    const facts = await tx`SELECT key, value FROM brain_facts WHERE section = ${s.data} ORDER BY key`;
    if (docs.length === 0 && facts.length === 0) return null;
    const parts = docs.map((d) => `## ${String(d.title)}\n\n${String(d.body)}`);
    if (facts.length) {
      parts.push(facts.map((f) => `- ${String(f.key)}: ${typeof f.value === "string" ? f.value : JSON.stringify(f.value)}`).join("\n"));
    }
    return parts.join("\n\n");
  });
}

export async function saveDraft(d: {
  agentId: string;
  runRowId: string | null;
  dedupeKey: string;
  to: string[];
  subject: string;
  body: string;
}): Promise<{ id: string }> {
  const a = agentId.parse(d.agentId);
  const k = dedupeKey.parse(d.dedupeKey);
  const run = d.runRowId && isUuid(d.runRowId) ? d.runRowId : null;
  return withRole("visaaa_runtime", async (tx) => {
    const ins = await tx`
      INSERT INTO drafts (dedupe_key, agent_id, run_id, to_addresses, subject, body)
      VALUES (${k}, ${a}, ${run}::uuid, ${d.to}::text[], ${d.subject}, ${d.body})
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING id`;
    if (ins.length) return { id: uuid.parse(ins[0].id) };
    const [row] = await tx`SELECT id FROM drafts WHERE dedupe_key = ${k}`;
    return { id: uuid.parse(row.id) };
  });
}

export const OutboxPayloadSchema = z
  .object({
    /** Slack channel name ("#ops") or id ("C123", "U123" for a DM). */
    channel: z.string().min(1).max(81),
    text: z.string().min(1).max(4000),
    threadTs: z.string().regex(/^\d{1,12}\.\d{1,8}$/).optional(),
  })
  .strict();
export type OutboxPayload = z.infer<typeof OutboxPayloadSchema>;

/** Payload of a web console update (the owner's Updates page). Plain text only. */
export const ConsolePayloadSchema = z
  .object({
    title: z.string().min(1).max(120).optional(),
    text: z.string().min(1).max(8000),
  })
  .strict();
export type ConsolePayload = z.infer<typeof ConsolePayloadSchema>;

/** Enqueue a Slack side effect. Idempotent on the dedupe key. */
export async function enqueueSlack(item: {
  dedupeKey: string;
  agentId: string;
  runRowId: string | null;
  kind: "slack.post" | "slack.reply";
  payload: OutboxPayload;
}): Promise<{ id: string; duplicate: boolean }> {
  return enqueueOutbox({ ...item, channel: "slack", payload: OutboxPayloadSchema.parse(item.payload) });
}

/** Enqueue a web console update. Idempotent on the dedupe key. */
export async function enqueueConsole(item: {
  dedupeKey: string;
  agentId: string;
  runRowId: string | null;
  kind: "console.post";
  payload: ConsolePayload;
}): Promise<{ id: string; duplicate: boolean }> {
  return enqueueOutbox({ ...item, channel: "web", payload: ConsolePayloadSchema.parse(item.payload) });
}

async function enqueueOutbox(item: {
  dedupeKey: string;
  agentId: string;
  runRowId: string | null;
  channel: "slack" | "web";
  kind: string;
  payload: object;
}): Promise<{ id: string; duplicate: boolean }> {
  const k = dedupeKey.parse(item.dedupeKey);
  const a = agentId.parse(item.agentId);
  const payload = item.payload;
  const run = item.runRowId && isUuid(item.runRowId) ? item.runRowId : null;
  return withRole("visaaa_runtime", async (tx) => {
    const ins = await tx`
      INSERT INTO outbox (dedupe_key, run_id, agent_id, channel, kind, payload)
      VALUES (${k}, (SELECT id FROM agent_runs WHERE id = ${run}::uuid), ${a}, ${item.channel}, ${item.kind},
              ${tx.json(payload as postgres.JSONValue)})
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING id`;
    if (ins.length) return { id: uuid.parse(ins[0].id), duplicate: false };
    const [row] = await tx`SELECT id FROM outbox WHERE dedupe_key = ${k}`;
    return { id: uuid.parse(row.id), duplicate: true };
  });
}

const RUN_STATUS: Record<string, { status: "succeeded" | "failed" | "cancelled"; code: string | null }> = {
  succeeded: { status: "succeeded", code: null },
  failed: { status: "failed", code: "RUN_FAILED" },
  denied: { status: "cancelled", code: "DENIED" },
  paused: { status: "cancelled", code: "PAUSED" },
  disabled: { status: "cancelled", code: "DISABLED" },
};

/** Write the final state of a run, creating the row if admission never did. */
export async function recordRunRow(r: {
  runId: string;
  agentId: string;
  dedupeKey: string;
  status: string;
  tainted: boolean;
  costUsd: number;
  model: string | null;
  startedAt: string;
  finishedAt: string;
  error?: string;
}): Promise<void> {
  const map = RUN_STATUS[r.status];
  if (!map) return; // "duplicate" and anything unknown: nothing to record
  const a = agentId.parse(r.agentId);
  const k = dedupeKey.parse(r.dedupeKey);
  const trig = triggerFromDedupeKey(a, k);
  const cost = Math.max(0, Number.isFinite(r.costUsd) ? r.costUsd : 0);
  await withRole("visaaa_runtime", async (tx) => {
    await tx`
      INSERT INTO agent_runs (id, agent_id, trigger_kind, trigger_ref, dedupe_key, status, tainted, cost_usd,
                              error_code, error_message, model, started_at, finished_at)
      VALUES (coalesce(${isUuid(r.runId) ? r.runId : null}::uuid, gen_random_uuid()), ${a}, ${trig.kind}, ${trig.ref}, ${k},
              ${map.status}, ${r.tainted}, ${cost}::numeric, ${map.code}, ${r.error?.slice(0, 1000) ?? null},
              ${r.model?.slice(0, 128) ?? null}, ${new Date(r.startedAt)}, ${new Date(r.finishedAt)})
      ON CONFLICT (dedupe_key) DO UPDATE SET
        status        = EXCLUDED.status,
        tainted       = agent_runs.tainted OR EXCLUDED.tainted,
        cost_usd      = greatest(agent_runs.cost_usd, EXCLUDED.cost_usd),
        error_code    = EXCLUDED.error_code,
        error_message = EXCLUDED.error_message,
        model         = coalesce(EXCLUDED.model, agent_runs.model),
        started_at    = coalesce(agent_runs.started_at, EXCLUDED.started_at),
        finished_at   = greatest(EXCLUDED.finished_at, coalesce(agent_runs.started_at, EXCLUDED.finished_at))`;
  });
}

/** A run by its dedupe key, if any. */
export async function runByDedupeKey(key: string): Promise<{ id: string; status: string } | null> {
  const k = dedupeKey.parse(key);
  return withRole("visaaa_runtime", async (tx) => {
    const rows = await tx`SELECT id, status FROM agent_runs WHERE dedupe_key = ${k}`;
    return rows.length ? z.object({ id: uuid, status: z.string() }).parse(rows[0]) : null;
  });
}
