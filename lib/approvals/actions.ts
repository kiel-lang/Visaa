import "server-only";
import type { ApprovalAction, ApprovalCard, ApprovalState, InboxDataSource } from "../channels/types";
import { ApprovalCardSchema } from "../channels/types";
import { applyOwnerApproval, type GatekeeperDeps } from "../change-control/gatekeeper";
import type { ApprovalNotifier } from "../change-control/wiring";
import { appendChangeEvent, consumeApproval } from "../db";
import {
  approvalById,
  approvalByTokenHash,
  approvalMessages,
  listPendingApprovals,
  ownerById,
  ownerBySlack,
  setApprovalDecision,
  sha256Hex,
  snoozeApproval,
  type ApprovalRow,
  type OwnerRow,
} from "../db/approvals";

/**
 * One handler for owner decisions, shared by Slack buttons and the web inbox.
 *
 * How the approval is found depends on who acts:
 * - Slack: `tokenId` is the bearer token from the button; we look up its sha256.
 * - Web: `tokenId` is the approval row id. The session already proved an
 *   owner, so the token (never stored) is not needed.
 * In both cases the actor must be a current owner, checked here against
 * `owners`, and allow/reject go through the atomic `consumeApproval`.
 */

export type ApprovalActor = { kind: "slack"; teamId?: string; userId: string } | { kind: "web"; ownerId: string };

export type ApprovalActionResult =
  | { ok: true; outcome: "allowed" | "rejected" | "snoozed"; detail?: string }
  | { ok: false; reason: "not-owner" | "not-found" | "already-handled" };

export type ApprovalActionDeps = {
  /** Built lazily: only allow and reject need GitHub. */
  gatekeeper: () => Promise<GatekeeperDeps>;
  slack: ApprovalNotifier | null;
  log?: (msg: string) => void;
};

async function resolveActor(actor: ApprovalActor): Promise<OwnerRow | null> {
  try {
    return actor.kind === "slack" ? await ownerBySlack(actor.teamId, actor.userId) : await ownerById(actor.ownerId);
  } catch {
    return null;
  }
}

async function findApproval(tokenId: string, actor: ApprovalActor): Promise<ApprovalRow | null> {
  return actor.kind === "slack" ? approvalByTokenHash(sha256Hex(tokenId)) : approvalById(tokenId);
}

async function updateCards(approvalId: string, state: ApprovalState, deps: ApprovalActionDeps): Promise<void> {
  if (!deps.slack) return;
  for (const m of await approvalMessages([approvalId]).catch(() => [])) {
    if (m.channel !== "slack") continue;
    await deps.slack.updateApproval({ channel: "slack", conversation: m.conversation, id: m.messageId }, state).catch(() => {});
  }
}

export async function handleApprovalAction(
  tokenId: string,
  action: ApprovalAction,
  actor: ApprovalActor,
  deps: ApprovalActionDeps,
): Promise<ApprovalActionResult> {
  const log = deps.log ?? (() => {});
  const owner = await resolveActor(actor);
  if (!owner) {
    log(`[visaaa] approval action refused: ${actor.kind} actor is not a current owner`);
    return { ok: false, reason: "not-owner" };
  }
  const approval = await findApproval(tokenId, actor);
  if (!approval) return { ok: false, reason: "not-found" };
  const who = `owner:${owner.githubLogin}`.slice(0, 128);
  const b = approval.binding;

  if (action === "later") {
    const until = await snoozeApproval(approval.id);
    if (!until) return { ok: false, reason: "already-handled" };
    await appendChangeEvent({
      kind: "snoozed",
      actor: who,
      repo: b.repo,
      pr: b.pr,
      headSha: b.headSha,
      detail: { approvalId: approval.id, until: until.toISOString(), via: actor.kind },
    });
    return { ok: true, outcome: "snoozed" };
  }

  if (approval.supersededAt) return { ok: false, reason: "already-handled" };
  // The one gate: atomic, single use, unexpired, every binding column matching the row.
  const consumed = await consumeApproval(approval.tokenHash, b, owner.id);
  if (!consumed) return { ok: false, reason: "already-handled" };

  if (action === "reject") {
    await setApprovalDecision(approval.id, "rejected");
    await appendChangeEvent({
      kind: "rejected",
      actor: who,
      repo: b.repo,
      pr: b.pr,
      headSha: b.headSha,
      lane: "owner",
      detail: { approvalId: approval.id, via: actor.kind },
    });
    try {
      const gk = await deps.gatekeeper();
      await gk.gh.setStatus(gk.repo, b.headSha, { state: "failure", description: "Rejected by owner" });
    } catch (e) {
      log(`[visaaa] approval ${approval.id}: rejected, but the GitHub status could not be set (${e instanceof Error ? e.message : "error"})`);
    }
    await updateCards(approval.id, "rejected", deps);
    return { ok: true, outcome: "rejected" };
  }

  await setApprovalDecision(approval.id, "allowed");
  await appendChangeEvent({
    kind: "approved",
    actor: who,
    repo: b.repo,
    pr: b.pr,
    headSha: b.headSha,
    lane: "owner",
    detail: { approvalId: approval.id, via: actor.kind },
  });
  await updateCards(approval.id, "approved", deps);
  let detail: string;
  try {
    // Re-evaluates from live GitHub state; merges only the exact head the owner saw.
    detail = await applyOwnerApproval(b, await deps.gatekeeper());
  } catch (e) {
    detail = "merge-error";
    log(`[visaaa] approval ${approval.id}: allowed, but merging failed (${e instanceof Error ? e.message : "error"})`);
    await appendChangeEvent({
      kind: "note",
      actor: who,
      repo: b.repo,
      pr: b.pr,
      headSha: b.headSha,
      detail: { approvalId: approval.id, text: "Allowed, but the merge could not run. The next change to the PR re-evaluates it." },
    }).catch(() => {});
  }
  return { ok: true, outcome: "allowed", detail };
}

/** The web inbox: live approvals as cards. The token id is the row id (the session authorizes). */
export const dbInbox: InboxDataSource = {
  async listPending(): Promise<ApprovalCard[]> {
    const rows = await listPendingApprovals();
    const cards: ApprovalCard[] = [];
    for (const r of rows) {
      const parsed = ApprovalCardSchema.safeParse({ ...(r.card ?? {}), tokenId: r.id });
      if (parsed.success) cards.push(parsed.data);
    }
    return cards;
  },
};
