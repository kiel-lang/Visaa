import { z } from "zod";

/**
 * Minimal GitHub REST client for the gatekeeper. Every response is validated;
 * nothing is trusted from webhook payloads. The token comes from an injected
 * provider (a GitHub App installation token in production).
 */

export type GitHubDeps = {
  token: () => Promise<string>;
  fetch?: typeof fetch;
  apiBase?: string;
};

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function githubClient(deps: GitHubDeps) {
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
    return schema.parse(res.status === 204 ? {} : await res.json());
  }

  return {
    pull: (repo: Repo, n: number) => call("GET", `/repos/${repo.owner}/${repo.name}/pulls/${n}`, PullSchema),
    pullFiles: async (repo: Repo, n: number) => {
      const out: PullFile[] = [];
      for (let page = 1; page <= 10; page++) {
        const batch = await call("GET", `/repos/${repo.owner}/${repo.name}/pulls/${n}/files?per_page=100&page=${page}`, z.array(PullFileSchema));
        out.push(...batch);
        if (batch.length < 100) return { files: out, complete: true };
      }
      return { files: out, complete: false };
    },
    tree: (repo: Repo, sha: string) => call("GET", `/repos/${repo.owner}/${repo.name}/git/trees/${sha}?recursive=1`, TreeSchema),
    blob: async (repo: Repo, sha: string) => {
      const b = await call("GET", `/repos/${repo.owner}/${repo.name}/git/blobs/${sha}`, BlobSchema);
      if (b.encoding !== "base64") throw new GitHubError(`unexpected blob encoding ${b.encoding}`, 500);
      const bytes = Buffer.from(b.content.replace(/\n/g, ""), "base64");
      return { bytes, text: new TextDecoder("utf-8", { fatal: false }).decode(bytes) };
    },
    branchHead: (repo: Repo, branch: string) =>
      call("GET", `/repos/${repo.owner}/${repo.name}/git/ref/heads/${encodeURIComponent(branch)}`, RefSchema).then((r) => r.object.sha),
    setStatus: (repo: Repo, sha: string, s: { state: "pending" | "success" | "failure" | "error"; description: string; targetUrl?: string }) =>
      call("POST", `/repos/${repo.owner}/${repo.name}/statuses/${sha}`, z.object({}).passthrough(), {
        state: s.state,
        context: STATUS_CONTEXT,
        description: s.description.slice(0, 140),
        ...(s.targetUrl ? { target_url: s.targetUrl } : {}),
      }),
    merge: (repo: Repo, n: number, sha: string) =>
      call("PUT", `/repos/${repo.owner}/${repo.name}/pulls/${n}/merge`, z.object({ merged: z.boolean(), sha: z.string() }), {
        sha,
        merge_method: "squash",
      }),
    collaboratorPermission: (repo: Repo, login: string) =>
      call("GET", `/repos/${repo.owner}/${repo.name}/collaborators/${encodeURIComponent(login)}/permission`, z.object({ permission: z.string() })).then(
        (r) => r.permission,
      ),
    reviews: (repo: Repo, n: number) => call("GET", `/repos/${repo.owner}/${repo.name}/pulls/${n}/reviews?per_page=100`, z.array(ReviewSchema)),
  };
}
export type GitHubClient = ReturnType<typeof githubClient>;

export const STATUS_CONTEXT = "visaaa/change-control";

export type Repo = { owner: string; name: string };

const sha = z.string().regex(/^[0-9a-f]{40}$/);

export const PullSchema = z.object({
  number: z.number().int(),
  /** Written by whoever opened the PR: unverified text, only ever shown labeled as such. */
  title: z.string().max(1000).optional(),
  state: z.string(),
  draft: z.boolean().optional(),
  merged: z.boolean().optional(),
  user: z.object({ login: z.string(), id: z.number(), type: z.string() }),
  head: z.object({ sha, ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ sha, ref: z.string(), repo: z.object({ full_name: z.string() }) }),
});
export type Pull = z.infer<typeof PullSchema>;

export const PullFileSchema = z.object({
  filename: z.string(),
  status: z.enum(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]),
  previous_filename: z.string().optional(),
  sha: z.string().nullable().optional(),
  patch: z.string().optional(),
});
export type PullFile = z.infer<typeof PullFileSchema>;

const TreeSchema = z.object({
  sha,
  truncated: z.boolean(),
  tree: z.array(z.object({ path: z.string(), mode: z.string(), type: z.string(), sha: z.string() })),
});
const BlobSchema = z.object({ content: z.string(), encoding: z.string() });
const RefSchema = z.object({ object: z.object({ sha }) });
const ReviewSchema = z.object({
  user: z.object({ login: z.string(), id: z.number(), type: z.string() }).nullable(),
  state: z.string(),
  commit_id: z.string().nullable(),
});
