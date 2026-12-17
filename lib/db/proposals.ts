import "server-only";
import { z } from "zod";
import { withRole } from "./index";

/**
 * proposals: which head SHA the agent app pushed, and whether the run that
 * proposed it saw untrusted input. Control role only (see 0002_wiring.sql).
 */

const sha = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/);
const uuid = z.uuid();

const ProposalRowSchema = z.object({
  head_sha: sha,
  dedupe_key: z.string(),
  repo: z.string(),
  branch: z.string(),
  pr: z.number().int().nullable(),
  agent_id: z.string(),
  run_id: uuid.nullable(),
  tainted: z.boolean(),
  taint_reasons: z.array(z.string()),
});
export type Proposal = {
  headSha: string;
  dedupeKey: string;
  repo: string;
  branch: string;
  pr: number | null;
  agentId: string;
  runId: string | null;
  tainted: boolean;
  taintReasons: string[];
};
const toProposal = (row: unknown): Proposal => {
  const r = ProposalRowSchema.parse(row);
  return {
    headSha: r.head_sha,
    dedupeKey: r.dedupe_key,
    repo: r.repo,
    branch: r.branch,
    pr: r.pr,
    agentId: r.agent_id,
    runId: r.run_id,
    tainted: r.tainted,
    taintReasons: r.taint_reasons,
  };
};

/**
 * Record a pushed head. Idempotent on the head SHA; a second record can only
 * add taint, never remove it.
 */
export async function recordProposal(p: {
  headSha: string;
  dedupeKey: string;
  repo: string;
  branch: string;
  agentId: string;
  runId: string | null;
  tainted: boolean;
  taintReasons: string[];
}): Promise<void> {
  const head = sha.parse(p.headSha);
  const run = p.runId && uuid.safeParse(p.runId).success ? p.runId : null;
  const reasons = p.taintReasons.map((r) => r.slice(0, 300)).slice(0, 20);
  await withRole("visaaa_control", async (tx) => {
    await tx`
      INSERT INTO proposals (head_sha, dedupe_key, repo, branch, agent_id, run_id, tainted, taint_reasons)
      VALUES (${head}, ${p.dedupeKey}, ${p.repo}, ${p.branch}, ${p.agentId}, ${run}::uuid, ${p.tainted}, ${reasons}::text[])
      ON CONFLICT (head_sha) DO UPDATE SET
        tainted = proposals.tainted OR EXCLUDED.tainted,
        taint_reasons = CASE WHEN EXCLUDED.tainted AND NOT proposals.tainted THEN EXCLUDED.taint_reasons ELSE proposals.taint_reasons END`;
  });
}

export async function setProposalPr(headSha: string, pr: number): Promise<void> {
  const head = sha.parse(headSha);
  const n = z.number().int().positive().parse(pr);
  await withRole("visaaa_control", (tx) => tx`UPDATE proposals SET pr = ${n} WHERE head_sha = ${head}`);
}

export async function proposalByDedupeKey(key: string): Promise<Proposal | null> {
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      SELECT head_sha, dedupe_key, repo, branch, pr, agent_id, run_id, tainted, taint_reasons
        FROM proposals WHERE dedupe_key = ${key}`;
    return rows.length ? toProposal(rows[0]) : null;
  });
}

/** True once the setup interview has proposed any agent (survives "Start over" in the chat). */
export async function interviewProposalExists(): Promise<boolean> {
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`SELECT 1 FROM proposals WHERE dedupe_key LIKE 'interview:%' LIMIT 1`;
    return rows.length > 0;
  });
}

export async function proposalByHead(headSha: string): Promise<Proposal | null> {
  const head = sha.safeParse(headSha);
  if (!head.success) return null;
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      SELECT head_sha, dedupe_key, repo, branch, pr, agent_id, run_id, tainted, taint_reasons
        FROM proposals WHERE head_sha = ${head.data}`;
    return rows.length ? toProposal(rows[0]) : null;
  });
}

/** The gatekeeper's taint check: an unknown head (or any error) is tainted. */
export async function isHeadTainted(headSha: string): Promise<boolean> {
  try {
    const p = await proposalByHead(headSha);
    return p === null ? true : p.tainted;
  } catch {
    return true;
  }
}
