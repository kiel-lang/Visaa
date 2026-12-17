import { z } from "zod";
import { GitHubError, type Repo } from "./client";

/**
 * Git data API calls the agent GitHub App needs to open a pull request:
 * blobs → tree on top of the base tree → commit → branch ref → pull request.
 * Every response is validated. Authenticated with an agent-app installation
 * token from the injected provider.
 */

export type AgentGitDeps = {
  token: () => Promise<string>;
  fetch?: typeof fetch;
  apiBase?: string;
};

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const PullRefSchema = z.object({ number: z.number().int().positive(), html_url: z.string().url() });

export function agentGit(deps: AgentGitDeps) {
  const f = deps.fetch ?? fetch;
  const base = deps.apiBase ?? "https://api.github.com";

  async function call<T>(method: string, path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const res = await f(`${base}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${await deps.token()}`,
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new GitHubError(`GitHub ${method} ${path.split("?")[0]} failed: HTTP ${res.status}`, res.status);
    return schema.parse(await res.json());
  }
  const r = (repo: Repo) => `/repos/${repo.owner}/${repo.name}`;

  return {
    defaultBranch: (repo: Repo) => call("GET", r(repo), z.object({ default_branch: z.string().min(1) })).then((x) => x.default_branch),
    branchHead: (repo: Repo, branch: string) =>
      call("GET", `${r(repo)}/git/ref/heads/${encodeURIComponent(branch)}`, z.object({ object: z.object({ sha }) })).then((x) => x.object.sha),
    commitTree: (repo: Repo, commit: string) =>
      call("GET", `${r(repo)}/git/commits/${commit}`, z.object({ tree: z.object({ sha }) })).then((x) => x.tree.sha),
    createBlob: (repo: Repo, content: string) =>
      call("POST", `${r(repo)}/git/blobs`, z.object({ sha }), { content, encoding: "utf-8" }).then((x) => x.sha),
    createTree: (repo: Repo, baseTree: string, entries: { path: string; sha: string }[]) =>
      call("POST", `${r(repo)}/git/trees`, z.object({ sha }), {
        base_tree: baseTree,
        tree: entries.map((e) => ({ path: e.path, mode: "100644", type: "blob", sha: e.sha })),
      }).then((x) => x.sha),
    createCommit: (repo: Repo, message: string, tree: string, parent: string) =>
      call("POST", `${r(repo)}/git/commits`, z.object({ sha }), { message, tree, parents: [parent] }).then((x) => x.sha),
    /** Create the branch, or (a retried attempt) move our own branch to the new commit. */
    putBranch: async (repo: Repo, branch: string, commit: string) => {
      try {
        await call("POST", `${r(repo)}/git/refs`, z.object({}).passthrough(), { ref: `refs/heads/${branch}`, sha: commit });
      } catch (e) {
        if (!(e instanceof GitHubError) || e.status !== 422) throw e;
        await call("PATCH", `${r(repo)}/git/refs/heads/${encodeURIComponent(branch)}`, z.object({}).passthrough(), { sha: commit, force: true });
      }
    },
    /** Open the PR, or return the open one for this branch (a retried attempt). */
    openPull: async (repo: Repo, p: { title: string; body: string; head: string; base: string }) => {
      try {
        return await call("POST", `${r(repo)}/pulls`, PullRefSchema, { ...p, maintainer_can_modify: false, draft: false });
      } catch (e) {
        if (!(e instanceof GitHubError) || e.status !== 422) throw e;
        const open = await call(
          "GET",
          `${r(repo)}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${p.head}`)}&per_page=1`,
          z.array(PullRefSchema),
        );
        if (!open[0]) throw e;
        return open[0];
      }
    },
  };
}
export type AgentGit = ReturnType<typeof agentGit>;
