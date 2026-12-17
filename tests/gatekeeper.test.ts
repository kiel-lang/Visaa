import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { applyOwnerApproval, isBinary, process, type Binding, type GatekeeperDeps } from "../lib/change-control/gatekeeper";
import type { GitHubClient, Pull } from "../lib/github/client";

const sha = (s: string) => createHash("sha1").update(s).digest("hex");
const BASE = sha("base");
const HEAD = sha("head");

const perms = JSON.stringify({
  version: 1,
  ceilings: { "slack.post": { channels: ["#general", "#sales"] }, "brain.read": {}, spend: { usdPerDay: 5 }, runs: { maxPerDay: 10 } },
});
const agent = (spend: string, channels = "'#general'") =>
  `id: brief\nname: Brief\npurpose: p\ntask: chat\ntrigger: { type: chat }\ncapabilities:\n  slack.post: { channels: [${channels}] }\n  spend: { usdPerDay: ${spend} }\n`;

type FileSpec = { path: string; status: "added" | "modified" | "removed"; base?: string; head?: string; mode?: string };

function fakeRepo(opts: {
  files: FileSpec[];
  author?: { login: string; type: string };
  mainHead?: string;
  reviews?: { login: string; id: number; type: string; state: string; commit_id: string }[];
  admins?: string[];
}) {
  const blobs = new Map<string, string>();
  const put = (text: string) => {
    const id = sha(`blob:${text}`);
    blobs.set(id, text);
    return id;
  };
  const baseTree = [{ path: "visaaa.permissions.json", mode: "100644", type: "blob", sha: put(perms) }];
  const headTree = [...baseTree];
  for (const f of opts.files) {
    if (f.base !== undefined) baseTree.push({ path: f.path, mode: "100644", type: "blob", sha: put(f.base) });
    if (f.head !== undefined) headTree.push({ path: f.path, mode: f.mode ?? "100644", type: "blob", sha: put(f.head) });
  }
  const statuses: { sha: string; state: string; description: string }[] = [];
  const merges: { n: number; sha: string }[] = [];
  let head = HEAD;
  const pull = (): Pull => ({
    number: 7,
    state: "open",
    draft: false,
    merged: false,
    user: { login: opts.author?.login ?? "visaaa-agent[bot]", id: 1, type: opts.author?.type ?? "Bot" },
    head: { sha: head, ref: "agent/x", repo: { full_name: "acme/ops" } },
    base: { sha: BASE, ref: "main", repo: { full_name: "acme/ops" } },
  });
  const gh = {
    pull: async () => pull(),
    pullFiles: async () => ({ files: opts.files.map((f) => ({ filename: f.path, status: f.status })), complete: true }),
    tree: async (_r: unknown, s: string) => ({ sha: s, truncated: false, tree: s === BASE ? baseTree : headTree }),
    blob: async (_r: unknown, id: string) => {
      const text = blobs.get(id)!;
      return { bytes: new TextEncoder().encode(text), text };
    },
    branchHead: async () => opts.mainHead ?? BASE,
    setStatus: async (_r: unknown, s: string, st: { state: string; description: string }) => {
      statuses.push({ sha: s, ...st });
      return {};
    },
    merge: async (_r: unknown, n: number, s: string) => {
      if (s !== head) throw new Error("HTTP 409");
      merges.push({ n, sha: s });
      return { merged: true, sha: sha("merge") };
    },
    reviews: async () => (opts.reviews ?? []).map((r) => ({ user: { login: r.login, id: r.id, type: r.type }, state: r.state, commit_id: r.commit_id })),
    collaboratorPermission: async (_r: unknown, login: string) => ((opts.admins ?? []).includes(login) ? "admin" : "write"),
  } as unknown as GitHubClient;

  const approvals: Binding[] = [];
  const events: string[] = [];
  const deps: GatekeeperDeps = {
    gh,
    repo: { owner: "acme", name: "ops" },
    defaultBranch: "main",
    agentLogin: "visaaa-agent[bot]",
    isTainted: async () => false,
    requestOwnerApproval: async (b) => {
      approvals.push(b);
    },
    recordEvent: async (e) => {
      events.push(e.kind);
    },
  };
  return { deps, statuses, merges, approvals, events, moveHead: (s: string) => (head = s) };
}

const A = "agents/brief.yaml";

describe("gatekeeper", () => {
  it("auto lane: success status then merge at the evaluated head", async () => {
    const r = fakeRepo({ files: [{ path: A, status: "modified", base: agent("2"), head: agent("1") }] });
    const { outcome } = await process(7, r.deps);
    expect(outcome).toBe("merged");
    expect(r.statuses.at(-1)).toMatchObject({ sha: HEAD, state: "success" });
    expect(r.merges).toEqual([{ n: 7, sha: HEAD }]);
  });

  it("owner lane: pending status and an approval bound to head and base", async () => {
    const r = fakeRepo({ files: [{ path: A, status: "modified", base: agent("1"), head: agent("1", "'#general', '#sales'") }] });
    expect((await process(7, r.deps)).outcome).toBe("awaiting-owner");
    expect(r.merges).toEqual([]);
    expect(r.approvals[0]).toMatchObject({ headSha: HEAD, baseSha: BASE, pr: 7, repo: "acme/ops" });
  });

  it("owner approval merges when nothing moved", async () => {
    const r = fakeRepo({ files: [{ path: A, status: "modified", base: agent("1"), head: agent("3") }] });
    await process(7, r.deps);
    expect(await applyOwnerApproval(r.approvals[0], r.deps)).toBe("merged");
    expect(r.merges).toEqual([{ n: 7, sha: HEAD }]);
  });

  it("owner approval is void if the head moved after the card was shown", async () => {
    const r = fakeRepo({ files: [{ path: A, status: "modified", base: agent("1"), head: agent("3") }] });
    await process(7, r.deps);
    r.moveHead(sha("pushed-later"));
    expect(await applyOwnerApproval(r.approvals[0], r.deps)).toBe("stale");
    expect(r.merges).toEqual([]);
    expect(r.events).toContain("approval-stale");
  });

  it("a forged binding (different digest) never merges", async () => {
    const r = fakeRepo({ files: [{ path: A, status: "modified", base: agent("1"), head: agent("3") }] });
    await process(7, r.deps);
    expect(await applyOwnerApproval({ ...r.approvals[0], cardDigest: "0".repeat(64) }, r.deps)).toBe("stale");
    expect(r.merges).toEqual([]);
  });

  it("developer lane: no merge without an admin approval of this head", async () => {
    const r = fakeRepo({ files: [{ path: "lib/x.ts", status: "modified", base: "a", head: "b" }] });
    expect((await process(7, r.deps)).outcome).toBe("awaiting-developer");
    expect(r.merges).toEqual([]);
  });

  it("developer lane: admin approval of an older commit does not count", async () => {
    const r = fakeRepo({
      files: [{ path: "lib/x.ts", status: "modified", base: "a", head: "b" }],
      reviews: [{ login: "dev", id: 9, type: "User", state: "APPROVED", commit_id: sha("old") }],
      admins: ["dev"],
    });
    expect((await process(7, r.deps)).outcome).toBe("awaiting-developer");
  });

  it("developer lane: non-admin and bot approvals do not count; admin at head does", async () => {
    const reviews = [
      { login: "writer", id: 2, type: "User", state: "APPROVED", commit_id: HEAD },
      { login: "helper[bot]", id: 3, type: "Bot", state: "APPROVED", commit_id: HEAD },
    ];
    const r1 = fakeRepo({ files: [{ path: "lib/x.ts", status: "modified", base: "a", head: "b" }], reviews, admins: ["helper[bot]"] });
    expect((await process(7, r1.deps)).outcome).toBe("awaiting-developer");
    const r2 = fakeRepo({
      files: [{ path: "lib/x.ts", status: "modified", base: "a", head: "b" }],
      reviews: [...reviews, { login: "admin", id: 4, type: "User", state: "APPROVED", commit_id: HEAD }],
      admins: ["admin"],
    });
    expect((await process(7, r2.deps)).outcome).toBe("merged");
  });

  it("developer lane: a later 'changes requested' from the same admin cancels the approval", async () => {
    const r = fakeRepo({
      files: [{ path: "lib/x.ts", status: "modified", base: "a", head: "b" }],
      reviews: [
        { login: "admin", id: 4, type: "User", state: "APPROVED", commit_id: HEAD },
        { login: "admin", id: 4, type: "User", state: "CHANGES_REQUESTED", commit_id: HEAD },
      ],
      admins: ["admin"],
    });
    expect((await process(7, r.deps)).outcome).toBe("awaiting-developer");
  });

  it("a PR not authored by the agent app is treated as tainted (never auto)", async () => {
    const r = fakeRepo({
      files: [{ path: A, status: "modified", base: agent("2"), head: agent("1") }],
      author: { login: "someone", type: "User" },
    });
    expect((await process(7, r.deps)).outcome).toBe("awaiting-owner");
  });

  it("a symlink at a config path goes to the developer lane", async () => {
    const r = fakeRepo({ files: [{ path: A, status: "modified", base: agent("2"), head: agent("1"), mode: "120000" }] });
    expect((await process(7, r.deps)).outcome).toBe("awaiting-developer");
  });

  it("does nothing but ask for an update when main has moved", async () => {
    const r = fakeRepo({ files: [{ path: A, status: "modified", base: agent("2"), head: agent("1") }], mainHead: sha("newer-main") });
    expect((await process(7, r.deps)).outcome).toBe("behind");
    expect(r.merges).toEqual([]);
    expect(r.statuses.at(-1)?.state).toBe("pending");
  });

  it("detects binary content", () => {
    expect(isBinary(new Uint8Array([104, 0, 105]))).toBe(true);
    expect(isBinary(new Uint8Array([0xff, 0xfe]))).toBe(true);
    expect(isBinary(new TextEncoder().encode("plain"))).toBe(false);
  });
});
