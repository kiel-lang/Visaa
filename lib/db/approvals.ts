import "server-only";
import { createHash, randomBytes } from "node:crypto";
import type postgres from "postgres";
import { z } from "zod";
import { withRole, type ApprovalBinding } from "./index";

/**
 * Approval rows, the owners who may act on them, and where their cards were
 * posted. Control role only.
 */

const uuid = z.uuid();
export const APPROVAL_TTL_DAYS = 7;
export const SNOOZE_HOURS = 24;

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** A fresh bearer token: 32 random bytes, base64url (43 chars). Only its sha256 is stored. */
export function newApprovalToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: sha256Hex(token) };
}

/* ------------------------------------------------------------------ */
/* owners                                                               */
/* ------------------------------------------------------------------ */

export type OwnerRow = { id: string; githubLogin: string; slackTeamId: string | null; slackUserId: string | null };
const OwnerRowSchema = z.object({
  id: uuid,
  github_login: z.string(),
  slack_team_id: z.string().nullable(),
  slack_user_id: z.string().nullable(),
});
const toOwner = (row: unknown): OwnerRow => {
  const r = OwnerRowSchema.parse(row);
  return { id: r.id, githubLogin: r.github_login, slackTeamId: r.slack_team_id, slackUserId: r.slack_user_id };
};

/** A current (not disabled) owner by Slack workspace and user. Both are required. */
export async function ownerBySlack(teamId: string | undefined | null, userId: string): Promise<OwnerRow | null> {
  if (!teamId || !userId) return null;
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      SELECT id, github_login, slack_team_id, slack_user_id FROM owners
       WHERE slack_team_id = ${teamId} AND slack_user_id = ${userId} AND disabled_at IS NULL`;
    return rows.length ? toOwner(rows[0]) : null;
  });
}

/** A current (not disabled) owner by id. */
export async function ownerById(id: string): Promise<OwnerRow | null> {
  if (!uuid.safeParse(id).success) return null;
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      SELECT id, github_login, slack_team_id, slack_user_id FROM owners WHERE id = ${id} AND disabled_at IS NULL`;
    return rows.length ? toOwner(rows[0]) : null;
  });
}

export async function ownersWithSlack(): Promise<OwnerRow[]> {
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      SELECT id, github_login, slack_team_id, slack_user_id FROM owners
       WHERE slack_user_id IS NOT NULL AND disabled_at IS NULL ORDER BY created_at, id`;
    return rows.map(toOwner);
  });
}

/* ------------------------------------------------------------------ */
/* approvals                                                            */
/* ------------------------------------------------------------------ */

export type ApprovalRow = {
  id: string;
  tokenHash: string;
  binding: ApprovalBinding;
  card: Record<string, unknown> | null;
  runId: string | null;
  createdAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
  consumedBy: string | null;
  snoozedUntil: Date | null;
  supersededAt: Date | null;
  decision: "allowed" | "rejected" | null;
};
const ApprovalRowSchema = z.object({
  id: uuid,
  token_hash: z.string(),
  repo: z.string(),
  pr: z.number().int(),
  head_sha: z.string(),
  base_sha: z.string(),
  policy_version: z.string(),
  card_digest: z.string(),
  card: z.record(z.string(), z.unknown()).nullable(),
  run_id: uuid.nullable(),
  created_at: z.date(),
  expires_at: z.date(),
  consumed_at: z.date().nullable(),
  consumed_by: uuid.nullable(),
  snoozed_until: z.date().nullable(),
  superseded_at: z.date().nullable(),
  decision: z.enum(["allowed", "rejected"]).nullable(),
});
const toApproval = (row: unknown): ApprovalRow => {
  const r = ApprovalRowSchema.parse(row);
  return {
    id: r.id,
    tokenHash: r.token_hash,
    binding: {
      repo: r.repo,
      pr: r.pr,
      headSha: r.head_sha,
      baseSha: r.base_sha,
      policyVersion: r.policy_version,
      cardDigest: r.card_digest,
    },
    card: r.card,
    runId: r.run_id,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    consumedAt: r.consumed_at,
    consumedBy: r.consumed_by,
    snoozedUntil: r.snoozed_until,
    supersededAt: r.superseded_at,
    decision: r.decision,
  };
};
const COLS = "id, token_hash, repo, pr, head_sha, base_sha, policy_version, card_digest, card, run_id, created_at, expires_at, consumed_at, consumed_by, snoozed_until, superseded_at, decision";

/**
 * Open an approval for a binding, or reuse the live one with the same binding.
 *
 * - A live approval for the exact binding that already reached someone (has
 *   posted messages) is returned with `token: null`: nothing new to send.
 * - A live one that reached nobody gets a fresh token (the old hash is
 *   replaced), so a retried job can post the cards it failed to post.
 * - Otherwise a new row is inserted, and every older live approval for the
 *   same PR is superseded (returned so their cards can be marked expired).
 */
export async function openApproval(args: {
  binding: ApprovalBinding;
  card: Record<string, unknown>;
  runId: string | null;
}): Promise<{ approval: ApprovalRow; token: string | null; superseded: string[] }> {
  const b = args.binding;
  const run = args.runId && uuid.safeParse(args.runId).success ? args.runId : null;
  return withRole("visaaa_control", async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`visaaa:approval:${b.repo}#${b.pr}`}, 0))`;
    const live = await tx.unsafe(
      `SELECT ${COLS} FROM approvals
        WHERE repo = $1 AND pr = $2 AND head_sha = $3 AND base_sha = $4 AND policy_version = $5 AND card_digest = $6
          AND consumed_at IS NULL AND superseded_at IS NULL AND expires_at > now()
        ORDER BY created_at DESC LIMIT 1`,
      [b.repo, b.pr, b.headSha, b.baseSha, b.policyVersion, b.cardDigest],
    );
    if (live.length) {
      const existing = toApproval(live[0]);
      const [{ n }] = await tx`SELECT count(*)::int AS n FROM approval_messages WHERE approval_id = ${existing.id}`;
      if (Number(n) > 0) return { approval: existing, token: null, superseded: [] };
      const t = newApprovalToken();
      await tx`UPDATE approvals SET token_hash = ${t.hash} WHERE id = ${existing.id}`;
      return { approval: { ...existing, tokenHash: t.hash }, token: t.token, superseded: [] };
    }
    const sup = await tx`
      UPDATE approvals SET superseded_at = now()
       WHERE repo = ${b.repo} AND pr = ${b.pr} AND consumed_at IS NULL AND superseded_at IS NULL
      RETURNING id`;
    const t = newApprovalToken();
    const rows = await tx`
      INSERT INTO approvals (token_hash, repo, pr, head_sha, base_sha, policy_version, card_digest, card, run_id, expires_at)
      VALUES (${t.hash}, ${b.repo}, ${b.pr}, ${b.headSha}, ${b.baseSha}, ${b.policyVersion}, ${b.cardDigest},
              ${tx.json(args.card as postgres.JSONValue)}, (SELECT id FROM agent_runs WHERE id = ${run}::uuid),
              now() + make_interval(days => ${APPROVAL_TTL_DAYS}))
      RETURNING ${tx.unsafe(COLS)}`;
    return { approval: toApproval(rows[0]), token: t.token, superseded: sup.map((r) => uuid.parse(r.id)) };
  });
}

export async function approvalByTokenHash(hash: string): Promise<ApprovalRow | null> {
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx.unsafe(`SELECT ${COLS} FROM approvals WHERE token_hash = $1`, [hash]);
    return rows.length ? toApproval(rows[0]) : null;
  });
}

export async function approvalById(id: string): Promise<ApprovalRow | null> {
  if (!uuid.safeParse(id).success) return null;
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx.unsafe(`SELECT ${COLS} FROM approvals WHERE id = $1`, [id]);
    return rows.length ? toApproval(rows[0]) : null;
  });
}

/** Live approvals for the inbox: unconsumed, unexpired, not superseded, not snoozed. Newest first. */
export async function listPendingApprovals(limit = 50): Promise<ApprovalRow[]> {
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx.unsafe(
      `SELECT ${COLS} FROM approvals
        WHERE consumed_at IS NULL AND superseded_at IS NULL AND expires_at > now()
          AND (snoozed_until IS NULL OR snoozed_until <= now())
        ORDER BY created_at DESC LIMIT $1`,
      [Math.max(1, Math.min(200, Math.floor(limit)))],
    );
    return rows.map(toApproval);
  });
}

/** "Ask me later": hide for SNOOZE_HOURS. Only a live approval can be snoozed. */
export async function snoozeApproval(id: string): Promise<Date | null> {
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      UPDATE approvals SET snoozed_until = now() + make_interval(hours => ${SNOOZE_HOURS})
       WHERE id = ${id} AND consumed_at IS NULL AND superseded_at IS NULL AND expires_at > now()
      RETURNING snoozed_until`;
    return rows.length ? z.date().parse(rows[0].snoozed_until) : null;
  });
}

/** Record the decision on an approval already consumed by consumeApproval. */
export async function setApprovalDecision(id: string, decision: "allowed" | "rejected"): Promise<void> {
  await withRole("visaaa_control", (tx) => tx`UPDATE approvals SET decision = ${decision} WHERE id = ${id} AND consumed_at IS NOT NULL`);
}

/* ------------------------------------------------------------------ */
/* approval_messages                                                    */
/* ------------------------------------------------------------------ */

export type ApprovalMessage = { channel: "slack" | "web"; conversation: string; messageId: string };

export async function addApprovalMessage(approvalId: string, m: ApprovalMessage): Promise<void> {
  await withRole("visaaa_control", (tx) => tx`
    INSERT INTO approval_messages (approval_id, channel, conversation, message_id)
    VALUES (${approvalId}, ${m.channel}, ${m.conversation.slice(0, 128)}, ${m.messageId.slice(0, 128)})
    ON CONFLICT DO NOTHING`);
}

export async function approvalMessages(approvalIds: string[]): Promise<(ApprovalMessage & { approvalId: string })[]> {
  const ids = approvalIds.filter((i) => uuid.safeParse(i).success);
  if (!ids.length) return [];
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      SELECT approval_id, channel, conversation, message_id FROM approval_messages
       WHERE approval_id = ANY(${ids}::uuid[]) ORDER BY created_at`;
    return rows.map((r) =>
      z
        .object({ approval_id: uuid, channel: z.enum(["slack", "web"]), conversation: z.string(), message_id: z.string() })
        .transform((x) => ({ approvalId: x.approval_id, channel: x.channel, conversation: x.conversation, messageId: x.message_id }))
        .parse(r),
    );
  });
}
