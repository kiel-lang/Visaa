import { createHash } from "node:crypto";
import { ownerConfigKind } from "../config/schemas";
import type { GitHubClient, Pull, PullFile, Repo } from "../github/client";
import { classifyChange, POLICY_VERSION } from "./classify";
import type { ChangedFile, LaneDecision } from "./types";

/**
 * The gatekeeper evaluates a pull request from live GitHub state, publishes
 * the required `visaaa/change-control` status, and merges only the exact head
 * SHA it evaluated. A webhook only triggers evaluation; it never authorizes.
 */

export type Binding = {
  repo: string; // owner/name
  pr: number;
  headSha: string;
  baseSha: string;
  policyVersion: string;
  /** Digest of the decision and card the owner saw. */
  cardDigest: string;
};

export type GatekeeperDeps = {
  gh: GitHubClient;
  repo: Repo;
  defaultBranch: string;
  /** Login of the agent GitHub App's bot user, e.g. "visaaa-agent[bot]". */
  agentLogin: string;
  /** Whether the run that produced this head SHA saw untrusted input. Unknown → true. */
  isTainted: (headSha: string) => Promise<boolean>;
  /** Ask the owners (Slack + web inbox). Returns when the request is recorded. */
  requestOwnerApproval: (binding: Binding, decision: LaneDecision, pr: Pull) => Promise<void>;
  recordEvent: (e: { kind: string; binding: Partial<Binding>; detail: string }) => Promise<void>;
  consoleUrl?: string;
};

export type Evaluation =
  | { kind: "skipped"; why: string }
  | { kind: "behind"; why: string }
  | { kind: "evaluated"; pr: Pull; decision: LaneDecision; binding: Binding };

export async function evaluate(n: number, deps: GatekeeperDeps): Promise<Evaluation> {
  const { gh, repo } = deps;
  const full = `${repo.owner}/${repo.name}`;
  const pr = await gh.pull(repo, n);

  if (pr.state !== "open" || pr.merged) return { kind: "skipped", why: "pull request is not open" };
  if (pr.draft) return { kind: "skipped", why: "pull request is a draft" };
  if (pr.base.ref !== deps.defaultBranch) return { kind: "skipped", why: `targets ${pr.base.ref}, not ${deps.defaultBranch}` };

  const mainHead = await gh.branchHead(repo, deps.defaultBranch);
  if (mainHead !== pr.base.sha) return { kind: "behind", why: `${deps.defaultBranch} has moved; the branch must be updated first` };

  const bind = (decision: LaneDecision): Binding => ({
    repo: full,
    pr: n,
    headSha: pr.head.sha,
    baseSha: pr.base.sha,
    policyVersion: POLICY_VERSION,
    cardDigest: digest({ policy: POLICY_VERSION, repo: full, pr: n, head: pr.head.sha, base: pr.base.sha, decision }),
  });
  const developer = (reason: string): Evaluation => {
    const decision: LaneDecision = { lane: "developer", reasons: [reason] };
    return { kind: "evaluated", pr, decision, binding: bind(decision) };
  };

  if (pr.head.repo?.full_name !== full) return developer("The change comes from a fork.");

  const { files, complete } = await gh.pullFiles(repo, n);
  if (!complete) return developer("The change touches too many files to review automatically.");

  const [headTree, baseTree] = await Promise.all([gh.tree(repo, pr.head.sha), gh.tree(repo, pr.base.sha)]);
  if (headTree.truncated || baseTree.truncated) return developer("The repository is too large to inspect fully.");
  const headIdx = new Map(headTree.tree.map((t) => [t.path, t]));
  const baseIdx = new Map(baseTree.tree.map((t) => [t.path, t]));

  const read = async (entry: { sha: string; type: string } | undefined) => {
    if (!entry || entry.type !== "blob") return { text: null as string | null, binary: false };
    const { bytes, text } = await gh.blob(repo, entry.sha);
    return { text, binary: isBinary(bytes) };
  };

  const changed: ChangedFile[] = [];
  for (const f of files) changed.push(await toChangedFile(f, headIdx, baseIdx, read));

  const permsEntry = baseIdx.get("visaaa.permissions.json");
  const basePermissions = (await read(permsEntry)).text;

  const authoredByAgent = pr.user.login === deps.agentLogin && pr.user.type === "Bot";
  const tainted = !authoredByAgent || (await deps.isTainted(pr.head.sha));

  const decision = classifyChange({ files: changed, tainted, basePermissions });
  if (!authoredByAgent && decision.lane !== "developer") {
    decision.reasons.push("It wasn't proposed by your VISAAA agent, so it is treated as outside input.");
  }
  return { kind: "evaluated", pr, decision, binding: bind(decision) };
}

async function toChangedFile(
  f: PullFile,
  headIdx: Map<string, { mode: string; type: string; sha: string }>,
  baseIdx: Map<string, { mode: string; type: string; sha: string }>,
  read: (e: { sha: string; type: string } | undefined) => Promise<{ text: string | null; binary: boolean }>,
): Promise<ChangedFile> {
  const status = f.status === "changed" || f.status === "unchanged" ? "modified" : f.status;
  const prevPath = f.previous_filename ?? f.filename;
  const headEntry = status === "removed" ? undefined : headIdx.get(f.filename);
  const baseEntry = status === "added" || status === "copied" ? undefined : baseIdx.get(prevPath);
  const mode = (headEntry ?? baseIdx.get(f.filename))?.mode ?? "unknown";

  // Contents only matter for owner-config paths; everything else is code regardless.
  const relevant = ownerConfigKind(f.filename) !== null;
  const after = relevant ? await read(headEntry) : { text: null, binary: false };
  const before = relevant ? await read(baseEntry) : { text: null, binary: false };

  return {
    path: f.filename,
    status,
    ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
    mode,
    ...(baseEntry ? { previousMode: baseEntry.mode } : {}),
    binary: after.binary || before.binary,
    before: before.text,
    after: status === "removed" ? null : after.text,
  };
}

/**
 * Evaluate, publish the status, and act on the lane:
 *   auto       → success status, squash-merge at the evaluated head SHA
 *   owner      → pending status, approval request bound to this exact head
 *   developer  → merge only if a repo admin approved this exact head on GitHub
 */
export async function process(n: number, deps: GatekeeperDeps): Promise<{ outcome: string; evaluation: Evaluation }> {
  const ev = await evaluate(n, deps);
  const { gh, repo } = deps;
  if (ev.kind === "skipped") return { outcome: "skipped", evaluation: ev };
  if (ev.kind === "behind") {
    const pr = await gh.pull(repo, n);
    await gh.setStatus(repo, pr.head.sha, { state: "pending", description: "Behind main: update the branch to continue" });
    return { outcome: "behind", evaluation: ev };
  }

  const { decision, binding, pr } = ev;
  const target = deps.consoleUrl ? `${deps.consoleUrl}/console/changes/${pr.number}` : undefined;
  await deps.recordEvent({ kind: "classified", binding, detail: `${decision.lane}: ${decision.reasons[0]}` });

  if (decision.lane === "auto") {
    return { outcome: await approveAndMerge(binding, deps, "Automatic: settings only, nothing can do more", target), evaluation: ev };
  }

  if (decision.lane === "owner") {
    await gh.setStatus(repo, binding.headSha, { state: "pending", description: "Waiting for the owner's OK", targetUrl: target });
    await deps.requestOwnerApproval(binding, decision, pr);
    return { outcome: "awaiting-owner", evaluation: ev };
  }

  if (await adminApprovedHead(binding.pr, binding.headSha, deps)) {
    return { outcome: await approveAndMerge(binding, deps, "Approved by a repository admin", target), evaluation: ev };
  }
  await gh.setStatus(repo, binding.headSha, { state: "pending", description: "Needs a developer to review on GitHub", targetUrl: target });
  return { outcome: "awaiting-developer", evaluation: ev };
}

/**
 * Called after an owner approval has been consumed atomically in the DB.
 * Re-evaluates from live state; merges only if nothing changed since the owner
 * saw the card. Otherwise the approval is void and a fresh evaluation runs.
 */
export async function applyOwnerApproval(binding: Binding, deps: GatekeeperDeps): Promise<string> {
  const ev = await evaluate(binding.pr, deps);
  if (ev.kind !== "evaluated") return `stale: ${ev.why}`;
  const same =
    ev.binding.headSha === binding.headSha &&
    ev.binding.baseSha === binding.baseSha &&
    ev.binding.policyVersion === binding.policyVersion &&
    ev.binding.cardDigest === binding.cardDigest;
  if (!same || ev.decision.lane !== "owner") {
    await deps.recordEvent({ kind: "approval-stale", binding, detail: "the change moved after approval; asking again" });
    await process(binding.pr, deps);
    return "stale";
  }
  return approveAndMerge(binding, deps, "Approved by the owner");
}

async function approveAndMerge(binding: Binding, deps: GatekeeperDeps, why: string, targetUrl?: string): Promise<string> {
  const { gh, repo } = deps;
  await gh.setStatus(repo, binding.headSha, { state: "success", description: why, targetUrl });
  try {
    const r = await gh.merge(repo, binding.pr, binding.headSha);
    await deps.recordEvent({ kind: "merged", binding, detail: `${why} (${r.sha.slice(0, 7)})` });
    return r.merged ? "merged" : "merge-refused";
  } catch (e) {
    // e.g. head moved (409/422) or ruleset refused (405): never retry blindly.
    await deps.recordEvent({ kind: "merge-failed", binding, detail: e instanceof Error ? e.message : "merge failed" });
    return "merge-failed";
  }
}

/**
 * A developer-lane change may merge only when a repository admin's latest
 * review is an approval of this exact head SHA. Bots never count, and
 * admin status is checked live, not taken from the review payload.
 */
async function adminApprovedHead(n: number, headSha: string, deps: GatekeeperDeps): Promise<boolean> {
  const { gh, repo } = deps;
  const latest = new Map<number, { login: string; state: string; commit: string | null; type: string }>();
  for (const r of await gh.reviews(repo, n)) {
    if (!r.user || r.state === "COMMENTED" || r.state === "PENDING") continue;
    latest.set(r.user.id, { login: r.user.login, state: r.state, commit: r.commit_id, type: r.user.type });
  }
  for (const r of latest.values()) {
    if (r.state !== "APPROVED" || r.commit !== headSha || r.type !== "User") continue;
    if ((await gh.collaboratorPermission(repo, r.login)) === "admin") return true;
  }
  return false;
}

export function digest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** NUL bytes or invalid UTF-8 → binary. */
export function isBinary(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}
