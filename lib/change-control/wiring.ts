import "server-only";
import type { Inngest } from "inngest";
import { z } from "zod";
import { ApprovalCardSchema, type ApprovalCard, type Channel } from "../channels/types";
import { appendChangeEvent, type ChangeEventKind } from "../db";
import { addApprovalMessage, approvalMessages, openApproval, ownersWithSlack } from "../db/approvals";
import { isHeadTainted, proposalByHead } from "../db/proposals";
import { agentGit } from "../github/agent-git";
import { installationTokens } from "../github/app";
import { githubClient, type GitHubClient, type Pull, type Repo } from "../github/client";
import { githubAppConfig, SetupIncompleteError, type SecretReader } from "../github/config";
import { process as processPr, type Binding, type GatekeeperDeps } from "./gatekeeper";
import type { LaneDecision } from "./types";

/**
 * Production GatekeeperDeps: taint from `proposals`, owner approvals as
 * `approvals` rows plus Slack cards, and the change timeline in `change_events`.
 */

export const PR_CHANGED_EVENT = "visaaa/github.pr.changed";
export const GATEKEEPER_ACTOR = "gatekeeper";

export type ApprovalNotifier = Pick<Channel, "requestApproval" | "updateApproval">;

export type GatekeeperWiring = {
  gh: GitHubClient;
  repo: Repo;
  defaultBranch: string;
  agentLogin: string;
  /** Slack channel for cards; null when Slack is not connected (the web inbox still lists them). */
  slack: ApprovalNotifier | null;
  consoleUrl?: string;
  log?: (msg: string) => void;
};

/** Card without its token id. Deterministic: same binding, decision and title in, same card out. */
export type StoredCard = Omit<ApprovalCard, "tokenId">;

export function buildApprovalCard(binding: Binding, decision: LaneDecision, prTitle: string | undefined): StoredCard {
  const reasons = decision.reasons.join(" ").slice(0, 2000) || "This change needs your OK.";
  const card: StoredCard = {
    title: `A settings change needs your OK (#${binding.pr})`,
    lane: decision.lane,
    facts: [
      { label: "Why it needs you", after: reasons },
      { label: "Pull request", after: `${binding.repo}#${binding.pr}` },
      { label: "Exact version", after: binding.headSha.slice(0, 12) },
    ],
    irreversible: [],
    // The PR title was written by the agent: unverified, rendered as a labeled quote.
    ...(prTitle && prTitle.trim() ? { agentNote: `Title: ${prTitle.trim().slice(0, 300)}` } : {}),
    actions: ["allow", "reject", "later"],
  };
  // Validate the shape now, with a placeholder token, so a bad card never reaches the DB.
  ApprovalCardSchema.parse({ ...card, tokenId: "placeholder-token-id" });
  return card;
}

/** Gatekeeper kinds → change_events kinds (the CHECK list in 0001/0002). */
export function changeEventKind(kind: string): ChangeEventKind {
  switch (kind) {
    case "classified":
    case "merged":
    case "approved":
    case "rejected":
    case "proposed":
      return kind;
    case "merge-failed":
      return "merge_failed";
    case "approval-stale":
      return "approval_stale";
    default:
      return "note";
  }
}

const LanePrefix = /^(auto|owner|developer):/;

export function gatekeeperDepsFor(w: GatekeeperWiring): GatekeeperDeps {
  const log = w.log ?? (() => {});
  return {
    gh: w.gh,
    repo: w.repo,
    defaultBranch: w.defaultBranch,
    agentLogin: w.agentLogin,
    consoleUrl: w.consoleUrl,
    isTainted: isHeadTainted,
    async recordEvent(e) {
      const lane = e.kind === "classified" ? LanePrefix.exec(e.detail)?.[1] : undefined;
      const mapped = changeEventKind(e.kind);
      await appendChangeEvent({
        kind: mapped,
        actor: GATEKEEPER_ACTOR,
        repo: e.binding.repo,
        pr: e.binding.pr,
        headSha: e.binding.headSha,
        ...(lane ? { lane: lane as "auto" | "owner" | "developer" } : {}),
        detail: {
          text: e.detail.slice(0, 2000),
          ...(mapped === "note" ? { kind: e.kind.slice(0, 64) } : {}),
          ...(e.binding.baseSha ? { baseSha: e.binding.baseSha } : {}),
          ...(e.binding.policyVersion ? { policyVersion: e.binding.policyVersion } : {}),
          ...(e.binding.cardDigest ? { cardDigest: e.binding.cardDigest } : {}),
        },
      });
    },
    async requestOwnerApproval(binding: Binding, decision: LaneDecision, pr: Pull) {
      const card = buildApprovalCard(binding, decision, pr.title);
      const proposal = await proposalByHead(binding.headSha);
      const { approval, token, superseded } = await openApproval({ binding, card, runId: proposal?.runId ?? null });

      if (superseded.length && w.slack) {
        for (const m of await approvalMessages(superseded)) {
          if (m.channel !== "slack") continue;
          await w.slack.updateApproval({ channel: "slack", conversation: m.conversation, id: m.messageId }, "expired").catch(() => {});
        }
      }
      if (token === null) return; // already requested and delivered for this exact binding

      await appendChangeEvent({
        kind: "approval_requested",
        actor: GATEKEEPER_ACTOR,
        repo: binding.repo,
        pr: binding.pr,
        headSha: binding.headSha,
        lane: decision.lane,
        ...(proposal ? { agentId: proposal.agentId } : {}),
        detail: { approvalId: approval.id, cardDigest: binding.cardDigest },
      });

      if (!w.slack) return;
      let failed = 0;
      for (const owner of await ownersWithSlack()) {
        try {
          const ref = await w.slack.requestApproval({ channel: "slack", channelId: owner.slackUserId! }, { ...card, tokenId: token });
          await addApprovalMessage(approval.id, { channel: "slack", conversation: ref.conversation, messageId: ref.id });
        } catch {
          failed++;
        }
      }
      if (failed) log(`[visaaa] approval ${approval.id}: ${failed} Slack card(s) could not be posted; the web inbox still has it`);
    },
  };
}

/**
 * Build the gatekeeper from Vault. Throws SetupIncompleteError until both
 * apps and the repository are known.
 */
export async function loadGatekeeperDeps(args: {
  secrets: SecretReader;
  repo: Repo | null;
  slack: ApprovalNotifier | null;
  fetch?: typeof fetch;
  consoleUrl?: string;
}): Promise<GatekeeperDeps> {
  if (!args.repo) throw new SetupIncompleteError(["the deployed repository (VERCEL_GIT_REPO_OWNER / VERCEL_GIT_REPO_SLUG)"]);
  const app = await githubAppConfig("gatekeeper", args.secrets);
  const agentSlug = await args.secrets("github.agent.slug");
  if (!agentSlug) throw new SetupIncompleteError(["github.agent.slug"]);
  const token = installationTokens({
    appId: app.appId,
    privateKey: async () => app.privateKey,
    installationId: app.installationId,
    repositoryIds: [app.repositoryId],
    fetch: args.fetch,
  });
  const defaultBranch = await agentGit({ token, fetch: args.fetch }).defaultBranch(args.repo);
  return gatekeeperDepsFor({
    gh: githubClient({ token, fetch: args.fetch }),
    repo: args.repo,
    defaultBranch,
    agentLogin: `${agentSlug}[bot]`,
    slack: args.slack,
    consoleUrl: args.consoleUrl,
    log: (m) => console.warn(m),
  });
}

const PrChangedSchema = z.object({ pr: z.number().int().positive() });

/** Evaluates a PR whenever the webhook says it changed. One evaluation per PR at a time. */
export function createGatekeeperFunction(client: Inngest, deps: () => Promise<GatekeeperDeps>) {
  return client.createFunction(
    {
      id: "gatekeeper-pr-changed",
      name: "Gatekeeper: evaluate pull request",
      triggers: [{ event: PR_CHANGED_EVENT }],
      concurrency: { key: "event.data.pr", limit: 1 },
      retries: 3,
    },
    async ({ event, step }) => {
      const parsed = PrChangedSchema.safeParse(event.data);
      if (!parsed.success) return { skipped: "invalid event data" };
      return step.run("evaluate", async () => {
        const r = await processPr(parsed.data.pr, await deps());
        return { pr: parsed.data.pr, outcome: r.outcome };
      });
    },
  );
}
