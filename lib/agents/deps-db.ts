import "server-only";
import { createHash } from "node:crypto";
import { ownerConfigKind } from "../config/schemas";
import { isPaused, releaseSpend, settleSpend } from "../db";
import { proposalByDedupeKey, recordProposal, setProposalPr } from "../db/proposals";
import { enqueueConsole, enqueueSlack, insertAudit, readBrainSection, recordRunRow, reserveAgentSpend, reserveRunSlot, saveDraft } from "../db/runtime";
import { agentGit, type AgentGit } from "../github/agent-git";
import { installationTokens } from "../github/app";
import type { Repo } from "../github/client";
import { githubAppConfig, SetupIncompleteError, type SecretReader } from "../github/config";
import type { AgentDeps, PullRequestRequest, PullRequestRef } from "./deps";

/**
 * Production AgentDeps over Postgres (lib/db) and the agent GitHub App.
 *
 * Roles: run admission, spend, audit, brain, drafts, outbox and run records
 * use visaaa_runtime. Only `openPr` touches control state (proposals), because
 * it already needs the agent app's private key from Vault.
 */

export type DbAgentDepsOptions = {
  /** The deployed repository. */
  repo: Repo;
  /** Git data client authenticated as the agent app (an installation token). */
  git: AgentGit;
  /** Called after an outbox insert so the dispatcher runs soon (best effort). */
  notifyOutbox?: () => Promise<void>;
};

export function dbAgentDeps(opts: DbAgentDepsOptions): AgentDeps {
  // The runtime's run id → the agent_runs row id (they differ on a retried occurrence).
  const runRows = new Map<string, string>();
  const rowFor = (runId: string) => runRows.get(runId) ?? runId;

  const notify = async () => {
    try {
      await opts.notifyOutbox?.();
    } catch {
      // The cron sweep delivers it anyway.
    }
  };

  return {
    outbox: {
      async enqueue(item) {
        const common = { dedupeKey: item.dedupeKey, agentId: item.agentId, runRowId: rowFor(item.runId) };
        const r =
          item.kind === "console.post"
            ? await enqueueConsole({ ...common, kind: "console.post", payload: item.payload })
            : await enqueueSlack({ ...common, kind: "slack.post", payload: { channel: item.payload.channel, text: item.payload.text } });
        if (!r.duplicate) await notify();
        return r;
      },
    },
    ledger: {
      async reserveRun(args) {
        const r = await reserveRunSlot(args);
        if (r.result === "ok") runRows.set(args.runId, r.rowId);
        return r.result;
      },
      async reserveSpend(args) {
        const r = await reserveAgentSpend({ agentId: args.agentId, runRowId: rowFor(args.runId), usd: args.usd, usdPerDay: args.usdPerDay, day: args.day });
        return r ? { ok: true, reservationId: r.id } : { ok: false };
      },
      async settleSpend({ reservationId, usd }) {
        if (usd > 0) await settleSpend(reservationId, usd);
        else await releaseSpend(reservationId);
      },
    },
    isPaused,
    async audit(entry) {
      try {
        await insertAudit(entry);
      } catch {
        // Must not throw: a denial stands whether or not it was written down.
      }
    },
    brain: { readSection: ({ section }) => readBrainSection(section) },
    drafts: {
      save: (d) => saveDraft({ agentId: d.agentId, runRowId: rowFor(d.runId), dedupeKey: d.dedupeKey, to: d.to, subject: d.subject, body: d.body }),
    },
    openPr: (req) => openPr(req, { repo: opts.repo, git: opts.git, runRowId: rowFor(req.runId) }),
    async recordRun(record) {
      await recordRunRow({ ...record, runId: rowFor(record.runId) });
    },
  };
}

/** Branch for a proposal: `visaaa/<agent>-<8 hex of the dedupe key>`, stable across retries. */
export function proposalBranch(agentId: string, dedupeKey: string): string {
  return `visaaa/${agentId}-${createHash("sha256").update(dedupeKey).digest("hex").slice(0, 8)}`;
}

/**
 * Open a PR with the agent app: blobs, a tree on the base branch's tree, a
 * commit, the branch, then the PR. The proposal (head SHA → taint) is
 * recorded before the branch exists, so the gatekeeper never sees our head
 * without its taint. Idempotent on the request's dedupe key.
 */
export async function openPr(req: PullRequestRequest, ctx: { repo: Repo; git: AgentGit; runRowId: string }): Promise<PullRequestRef> {
  // Re-check: only owner configuration, whatever the tool layer did.
  if (req.files.length === 0) throw new Error("a proposal needs at least one file");
  for (const f of req.files) {
    if (!ownerConfigKind(f.path)) throw new Error(`${f.path} is not an owner configuration file`);
  }
  const { repo, git } = ctx;
  const full = `${repo.owner}/${repo.name}`;

  const done = await proposalByDedupeKey(req.dedupeKey);
  if (done?.pr) return { number: done.pr, url: `https://github.com/${full}/pull/${done.pr}` };

  const branch = proposalBranch(req.agentId, req.dedupeKey);
  const base = await git.defaultBranch(repo);
  let commit: string;
  if (done) {
    // A retry after a partial attempt: the commit and its taint are already recorded.
    commit = done.headSha;
    if (req.tainted && !done.tainted) {
      await recordProposal({ ...done, runId: done.runId, tainted: true, taintReasons: req.taintReasons });
    }
  } else {
    const baseSha = await git.branchHead(repo, base);
    const baseTree = await git.commitTree(repo, baseSha);
    const entries: { path: string; sha: string }[] = [];
    for (const f of req.files) entries.push({ path: f.path, sha: await git.createBlob(repo, f.content) });
    const tree = await git.createTree(repo, baseTree, entries);
    commit = await git.createCommit(repo, commitMessage(req), tree, baseSha);
    await recordProposal({
      headSha: commit,
      dedupeKey: req.dedupeKey,
      repo: full,
      branch,
      agentId: req.agentId,
      runId: ctx.runRowId,
      tainted: req.tainted,
      taintReasons: req.taintReasons,
    });
  }

  await git.putBranch(repo, branch, commit);
  const pr = await git.openPull(repo, { title: req.title, body: prBody(req), head: branch, base });
  await setProposalPr(commit, pr.number);
  return { number: pr.number, url: pr.html_url };
}

function commitMessage(req: PullRequestRequest): string {
  return `${req.title}\n\nProposed by agent ${req.agentId}.`;
}

function prBody(req: PullRequestRequest): string {
  const lines = [
    `Proposed by the VISAAA agent \`${req.agentId}\`. The summary below was written by the agent and is unverified.`,
    "",
    req.summary,
    "",
    `Files: ${req.files.map((f) => `\`${f.path}\``).join(", ")}`,
  ];
  if (req.tainted) lines.push("", `This proposal came from a run that saw untrusted input (${req.taintReasons.join("; ") || "unspecified"}). It needs the owner's approval.`);
  return lines.join("\n");
}

/**
 * Build production deps for one run. Fails with SetupIncompleteError, naming
 * what is missing, until the database, the repository and the agent GitHub
 * App are set up.
 */
export async function productionAgentDeps(args: {
  secrets: SecretReader;
  repo: Repo | null;
  fetch?: typeof fetch;
  notifyOutbox?: () => Promise<void>;
}): Promise<AgentDeps> {
  const missing: string[] = [];
  if (!process.env.POSTGRES_URL) missing.push("POSTGRES_URL");
  if (!args.repo) missing.push("the deployed repository (VERCEL_GIT_REPO_OWNER / VERCEL_GIT_REPO_SLUG)");
  if (missing.length) throw new SetupIncompleteError(missing);
  const app = await githubAppConfig("agent", args.secrets);
  const token = installationTokens({
    appId: app.appId,
    privateKey: async () => app.privateKey,
    installationId: app.installationId,
    repositoryIds: [app.repositoryId],
    permissions: { contents: "write", pull_requests: "write" },
    fetch: args.fetch,
  });
  return dbAgentDeps({ repo: args.repo!, git: agentGit({ token, fetch: args.fetch }), notifyOutbox: args.notifyOutbox });
}
