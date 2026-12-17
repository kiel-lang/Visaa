import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dbAgentDeps, proposalBranch } from "../lib/agents/deps-db";
import type { PullRequestRequest } from "../lib/agents/deps";
import { runAgent } from "../lib/agents/run";
import { dbInbox, handleApprovalAction, type ApprovalActionDeps } from "../lib/approvals/actions";
import type { ApprovalCard, ApprovalState, Recipient, SentRef } from "../lib/channels/types";
import { process as processPr } from "../lib/change-control/gatekeeper";
import { gatekeeperDepsFor, type ApprovalNotifier } from "../lib/change-control/wiring";
import { handleSlackEvent } from "../lib/chat/slack";
import { closeDb } from "../lib/db";
import { dbEventDedupe } from "../lib/db/inbound";
import { isHeadTainted, recordProposal } from "../lib/db/proposals";
import { listUpdates } from "../lib/db/updates";
import { enqueueConsole, enqueueSlack, reserveAgentSpend, reserveRunSlot } from "../lib/db/runtime";
import { agentGit } from "../lib/github/agent-git";
import type { GitHubClient, Pull } from "../lib/github/client";
import { dispatchOutbox } from "../lib/outbox/dispatch";
import { runMigrations } from "../scripts/migrator";
import { makeAgent, mockModel, textStep, toolCallStep } from "./helpers/fake-deps";
import { pgAvailable, startCluster, type TestCluster } from "./helpers/pg";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");
const sha = (s: string) => createHash("sha1").update(s).digest("hex");
const BASE = sha("base");
const REPO = { owner: "acme", name: "shop" };
const AGENT_LOGIN = "visaaa-shop-agent[bot]";

const perms = JSON.stringify({
  version: 1,
  ceilings: { "slack.post": { channels: ["#general", "#sales"] }, "brain.read": {}, spend: { usdPerDay: 5 }, runs: { maxPerDay: 10 } },
});
const agentYaml = (spend: string) =>
  `id: brief\nname: Brief\npurpose: p\ntask: chat\ntrigger: { type: chat }\ncapabilities:\n  slack.post: { channels: ['#general'] }\n  spend: { usdPerDay: ${spend} }\n`;

/** A fake GitHub for the gatekeeper: one PR changing agents/brief.yaml from `before` to `after`. */
function fakeGitHub(opts: { pr: number; head: string; before: string; after: string; title?: string }) {
  const blobs = new Map<string, string>();
  const put = (text: string) => {
    const id = sha(`blob:${text}`);
    blobs.set(id, text);
    return id;
  };
  const baseTree = [
    { path: "visaaa.permissions.json", mode: "100644", type: "blob", sha: put(perms) },
    { path: "agents/brief.yaml", mode: "100644", type: "blob", sha: put(opts.before) },
  ];
  const headTree = [baseTree[0], { path: "agents/brief.yaml", mode: "100644", type: "blob", sha: put(opts.after) }];
  const statuses: { sha: string; state: string; description: string }[] = [];
  const merges: { n: number; sha: string }[] = [];
  const pull = (): Pull => ({
    number: opts.pr,
    title: opts.title ?? "Raise the brief budget",
    state: merges.length ? "closed" : "open",
    draft: false,
    merged: merges.length > 0,
    user: { login: AGENT_LOGIN, id: 1, type: "Bot" },
    head: { sha: opts.head, ref: "visaaa/brief-x", repo: { full_name: "acme/shop" } },
    base: { sha: BASE, ref: "main", repo: { full_name: "acme/shop" } },
  });
  const gh = {
    pull: async () => pull(),
    pullFiles: async () => ({ files: [{ filename: "agents/brief.yaml", status: "modified" }], complete: true }),
    tree: async (_r: unknown, s: string) => ({ sha: s, truncated: false, tree: s === BASE ? baseTree : headTree }),
    blob: async (_r: unknown, id: string) => {
      const text = blobs.get(id)!;
      return { bytes: new TextEncoder().encode(text), text };
    },
    branchHead: async () => BASE,
    setStatus: async (_r: unknown, s: string, st: { state: string; description: string }) => {
      statuses.push({ sha: s, ...st });
      return {};
    },
    merge: async (_r: unknown, n: number, s: string) => {
      merges.push({ n, sha: s });
      return { merged: true, sha: sha("merge") };
    },
    reviews: async () => [],
    collaboratorPermission: async () => "write",
  } as unknown as GitHubClient;
  return { gh, statuses, merges };
}

function fakeSlack() {
  const cards: { to: Recipient; card: ApprovalCard }[] = [];
  const updates: { ref: SentRef; state: ApprovalState }[] = [];
  const sent: { to: Recipient; text: string }[] = [];
  let n = 0;
  const notifier: ApprovalNotifier & { send: (to: Recipient, m: { text: string }) => Promise<SentRef> } = {
    requestApproval: async (to, card) => {
      cards.push({ to, card });
      return { channel: "slack", conversation: `D-${to.channel === "slack" ? to.channelId : "x"}`, id: `1700000000.${String(++n).padStart(6, "0")}` };
    },
    updateApproval: async (ref, state) => {
      updates.push({ ref, state });
    },
    send: async (to, m) => {
      sent.push({ to, text: m.text });
      return { channel: "slack", conversation: to.channel === "slack" ? to.channelId : "x", id: `1700000001.${String(++n).padStart(6, "0")}` };
    },
  };
  return { notifier, cards, updates, sent };
}

/** Fake GitHub REST for the agent app's git data calls. */
function fakeGitFetch() {
  const calls: { method: string; path: string; body: unknown }[] = [];
  let commits = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname + url.search, body });
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
    const p = url.pathname;
    if (method === "GET" && p === "/repos/acme/shop") return json({ default_branch: "main" });
    if (method === "GET" && p === "/repos/acme/shop/git/ref/heads/main") return json({ object: { sha: BASE } });
    if (method === "GET" && p === `/repos/acme/shop/git/commits/${BASE}`) return json({ tree: { sha: sha("base-tree") } });
    if (method === "POST" && p === "/repos/acme/shop/git/blobs") return json({ sha: sha(`blob:${(body as { content: string }).content}`) }, 201);
    if (method === "POST" && p === "/repos/acme/shop/git/trees") return json({ sha: sha("tree") }, 201);
    if (method === "POST" && p === "/repos/acme/shop/git/commits") return json({ sha: sha(`commit-${++commits}`) }, 201);
    if (method === "POST" && p === "/repos/acme/shop/git/refs") return json({ ref: "x" }, 201);
    if (method === "POST" && p === "/repos/acme/shop/pulls") return json({ number: 42, html_url: "https://github.com/acme/shop/pull/42" }, 201);
    return json({ message: "not found" }, 404);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe.skipIf(!pgAvailable)("end-to-end wiring (real Postgres)", () => {
  let cluster: TestCluster;
  let admin: postgres.Sql;
  let ownerId: string;
  let headSeq = 0;
  const nextHead = () => sha(`head-${++headSeq}`);

  beforeAll(async () => {
    cluster = await startCluster();
    const url = await cluster.createDb("wiring");
    process.env.POSTGRES_URL = url;
    admin = postgres(url, { max: 4, prepare: false, onnotice: () => {} });
    await runMigrations(postgres(url, { max: 1, prepare: false, onnotice: () => {} }), MIGRATIONS);
    const [o] = await admin`
      INSERT INTO owners (github_id, github_login, slack_team_id, slack_user_id, role)
      VALUES (100, 'example-owner', 'T1', 'U1', 'owner') RETURNING id`;
    ownerId = o.id;
    await admin`INSERT INTO owners (github_id, github_login, slack_team_id, slack_user_id, disabled_at)
                VALUES (101, 'former-owner', 'T1', 'U9', now())`;
    await admin`INSERT INTO owners (github_id, github_login) VALUES (102, 'web-only-owner')`;
  }, 60_000);
  afterAll(async () => {
    await closeDb();
    await admin?.end({ timeout: 2 });
    await cluster?.stop();
  });

  const pr = (overrides: Partial<PullRequestRequest> = {}): PullRequestRequest => ({
    agentId: "brief",
    runId: crypto.randomUUID(),
    dedupeKey: `brief:chat:${crypto.randomUUID()}:propose_change:1`,
    title: "Lower the brief budget",
    summary: "Spend less.",
    files: [{ path: "agents/brief.yaml", content: agentYaml("1") }],
    tainted: false,
    taintReasons: [],
    ...overrides,
  });

  describe("openPr (agent app)", () => {
    it("pushes blobs → tree → commit → branch → PR and records the head's taint", async () => {
      const gh = fakeGitFetch();
      const deps = dbAgentDeps({ repo: REPO, git: agentGit({ token: async () => "test-token", fetch: gh.fetchImpl }) });
      const req = pr({ tainted: true, taintReasons: ["called web_fetch"] });
      const ref = await deps.openPr(req);
      expect(ref).toEqual({ number: 42, url: "https://github.com/acme/shop/pull/42" });

      const order = gh.calls.map((c) => `${c.method} ${c.path.replace(/[0-9a-f]{40}/, "<sha>")}`);
      expect(order).toEqual([
        "GET /repos/acme/shop",
        "GET /repos/acme/shop/git/ref/heads/main",
        "GET /repos/acme/shop/git/commits/<sha>",
        "POST /repos/acme/shop/git/blobs",
        "POST /repos/acme/shop/git/trees",
        "POST /repos/acme/shop/git/commits",
        "POST /repos/acme/shop/git/refs",
        "POST /repos/acme/shop/pulls",
      ]);
      expect(gh.calls[4].body).toMatchObject({ base_tree: sha("base-tree"), tree: [{ path: "agents/brief.yaml", mode: "100644", type: "blob" }] });
      expect(gh.calls[6].body).toMatchObject({ ref: `refs/heads/${proposalBranch("brief", req.dedupeKey)}` });
      expect(proposalBranch("brief", req.dedupeKey)).toMatch(/^visaaa\/brief-[0-9a-f]{8}$/);

      const head = (gh.calls[5] && sha("commit-1")) as string;
      const [row] = await admin`SELECT tainted, taint_reasons, pr, repo FROM proposals WHERE head_sha = ${head}`;
      expect(row).toMatchObject({ tainted: true, taint_reasons: ["called web_fetch"], pr: 42, repo: "acme/shop" });
      expect(await isHeadTainted(head)).toBe(true);

      // A retried step with the same dedupe key opens nothing new.
      const before = gh.calls.length;
      expect(await deps.openPr(req)).toEqual(ref);
      expect(gh.calls.length).toBe(before);
    });

    it("refuses any path that is not owner configuration, before touching GitHub", async () => {
      const gh = fakeGitFetch();
      const deps = dbAgentDeps({ repo: REPO, git: agentGit({ token: async () => "t", fetch: gh.fetchImpl }) });
      await expect(deps.openPr(pr({ files: [{ path: "lib/evil.ts", content: "x" }] }))).rejects.toThrow(/not an owner configuration file/);
      await expect(deps.openPr(pr({ files: [{ path: ".github/workflows/x.yml", content: "x" }] }))).rejects.toThrow(/not an owner configuration file/);
      expect(gh.calls).toEqual([]);
    });

    it("taint can be added to a recorded head but never removed", async () => {
      const head = nextHead();
      const base = { headSha: head, dedupeKey: `k-${head}`, repo: "acme/shop", branch: "visaaa/brief-abcdef12", agentId: "brief", runId: null };
      await recordProposal({ ...base, tainted: true, taintReasons: ["x"] });
      await recordProposal({ ...base, tainted: false, taintReasons: [] });
      expect(await isHeadTainted(head)).toBe(true);
      await expect(admin`UPDATE proposals SET tainted = false WHERE head_sha = ${head}`).rejects.toThrow(/cannot be untainted/);
      expect(await isHeadTainted(sha("never-seen"))).toBe(true);
    });

    it("the runtime role cannot read or write proposals", async () => {
      const { withRole } = await import("../lib/db");
      await expect(withRole("visaaa_runtime", (tx) => tx`SELECT * FROM proposals`)).rejects.toThrow(/permission denied/);
    });
  });

  describe("gatekeeper deps end to end", () => {
    const setup = async (opts: { pr: number; before: string; after: string; tainted?: boolean | null }) => {
      const head = nextHead();
      if (opts.tainted !== null) {
        await recordProposal({
          headSha: head,
          dedupeKey: `gk-${head}`,
          repo: "acme/shop",
          branch: "visaaa/brief-0000aaaa",
          agentId: "brief",
          runId: null,
          tainted: opts.tainted ?? false,
          taintReasons: [],
        });
      }
      const gh = fakeGitHub({ pr: opts.pr, head, before: opts.before, after: opts.after });
      const slack = fakeSlack();
      const deps = gatekeeperDepsFor({ gh: gh.gh, repo: REPO, defaultBranch: "main", agentLogin: AGENT_LOGIN, slack: slack.notifier });
      const actionDeps: ApprovalActionDeps = { gatekeeper: async () => deps, slack: slack.notifier };
      return { head, gh, slack, deps, actionDeps };
    };
    const events = async (n: number) => (await admin`SELECT kind, lane, actor FROM change_events WHERE pr = ${n} ORDER BY id`).map((r) => r.kind);

    it("auto lane merges an untainted narrowing change", async () => {
      const s = await setup({ pr: 1, before: agentYaml("2"), after: agentYaml("1") });
      expect((await processPr(1, s.deps)).outcome).toBe("merged");
      expect(s.gh.merges).toEqual([{ n: 1, sha: s.head }]);
      expect(await events(1)).toEqual(["classified", "merged"]);
    });

    it("an unknown head is tainted, so the same change waits for the owner", async () => {
      const s = await setup({ pr: 2, before: agentYaml("2"), after: agentYaml("1"), tainted: null });
      expect((await processPr(2, s.deps)).outcome).toBe("awaiting-owner");
      expect(s.gh.merges).toEqual([]);
    });

    it("owner lane: one approval row with a deterministic card, a Slack card per owner with Slack, idempotent on retry", async () => {
      const s = await setup({ pr: 3, before: agentYaml("1"), after: agentYaml("3") });
      expect((await processPr(3, s.deps)).outcome).toBe("awaiting-owner");
      expect((await processPr(3, s.deps)).outcome).toBe("awaiting-owner"); // a retried job

      const rows = await admin`SELECT id, token_hash, card, head_sha, expires_at - created_at AS ttl FROM approvals WHERE pr = 3`;
      expect(rows).toHaveLength(1);
      expect(rows[0].head_sha).toBe(s.head);
      expect(rows[0].card).toMatchObject({ lane: "owner", actions: ["allow", "reject", "later"], agentNote: "Title: Raise the brief budget" });
      expect(rows[0].card.tokenId).toBeUndefined();

      // Only the enabled owner with a Slack id gets a card; the button carries the token, whose hash is stored.
      expect(s.slack.cards).toHaveLength(1);
      expect(s.slack.cards[0].to).toEqual({ channel: "slack", channelId: "U1" });
      const token = s.slack.cards[0].card.tokenId;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(createHash("sha256").update(token).digest("hex")).toBe(rows[0].token_hash);
      expect(await events(3)).toEqual(["classified", "approval_requested", "classified"]);

      // The web inbox lists the same row, keyed by its id.
      const inbox = await dbInbox.listPending();
      expect(inbox.find((c) => c.tokenId === rows[0].id)).toMatchObject({ title: rows[0].card.title });
    });

    it("Slack allow consumes once, merges the bound head and updates the card; a replayed click does nothing", async () => {
      const s = await setup({ pr: 4, before: agentYaml("1"), after: agentYaml("3") });
      await processPr(4, s.deps);
      const token = s.slack.cards[0].card.tokenId;

      const r = await handleApprovalAction(token, "allow", { kind: "slack", teamId: "T1", userId: "U1" }, s.actionDeps);
      expect(r).toEqual({ ok: true, outcome: "allowed", detail: "merged" });
      expect(s.gh.merges).toEqual([{ n: 4, sha: s.head }]);
      expect(s.slack.updates.map((u) => u.state)).toEqual(["approved"]);
      const [row] = await admin`SELECT consumed_at, consumed_by, decision FROM approvals WHERE pr = 4`;
      expect(row.consumed_by).toBe(ownerId);
      expect(row.decision).toBe("allowed");

      const replay = await handleApprovalAction(token, "allow", { kind: "slack", teamId: "T1", userId: "U1" }, s.actionDeps);
      expect(replay).toEqual({ ok: false, reason: "already-handled" });
      expect(s.gh.merges).toHaveLength(1);
      expect(s.slack.updates).toHaveLength(1);
      expect(await events(4)).toEqual(["classified", "approval_requested", "approved", "merged"]);
    });

    it("a non-owner click is refused and consumes nothing", async () => {
      const s = await setup({ pr: 5, before: agentYaml("1"), after: agentYaml("3") });
      await processPr(5, s.deps);
      const token = s.slack.cards[0].card.tokenId;
      for (const actor of [
        { kind: "slack" as const, teamId: "T1", userId: "U-stranger" },
        { kind: "slack" as const, teamId: "T-other", userId: "U1" }, // right user id, wrong workspace
        { kind: "slack" as const, userId: "U1" }, // no workspace
        { kind: "slack" as const, teamId: "T1", userId: "U9" }, // disabled owner
        { kind: "web" as const, ownerId: crypto.randomUUID() },
        { kind: "web" as const, ownerId: "dev-owner" },
      ]) {
        expect(await handleApprovalAction(token, "allow", actor, s.actionDeps)).toEqual({ ok: false, reason: "not-owner" });
      }
      const [row] = await admin`SELECT consumed_at FROM approvals WHERE pr = 5`;
      expect(row.consumed_at).toBeNull();
      expect(s.gh.merges).toEqual([]);
      // A forged token from a real owner finds nothing.
      expect(await handleApprovalAction("A".repeat(43), "allow", { kind: "slack", teamId: "T1", userId: "U1" }, s.actionDeps)).toEqual({
        ok: false,
        reason: "not-found",
      });
    });

    it("web reject consumes, sets a failure status and records the rejection", async () => {
      const s = await setup({ pr: 6, before: agentYaml("1"), after: agentYaml("3") });
      await processPr(6, s.deps);
      const [{ id }] = await admin`SELECT id FROM approvals WHERE pr = 6`;
      const r = await handleApprovalAction(id, "reject", { kind: "web", ownerId }, s.actionDeps);
      expect(r).toEqual({ ok: true, outcome: "rejected" });
      expect(s.gh.statuses.at(-1)).toMatchObject({ sha: s.head, state: "failure", description: "Rejected by owner" });
      expect(s.gh.merges).toEqual([]);
      expect(s.slack.updates.map((u) => u.state)).toEqual(["rejected"]);
      expect(await events(6)).toEqual(["classified", "approval_requested", "rejected"]);
      expect(await handleApprovalAction(id, "allow", { kind: "web", ownerId }, s.actionDeps)).toEqual({ ok: false, reason: "already-handled" });
    });

    it("later snoozes for 24h without consuming; the inbox hides it until then", async () => {
      const s = await setup({ pr: 7, before: agentYaml("1"), after: agentYaml("3") });
      await processPr(7, s.deps);
      const token = s.slack.cards[0].card.tokenId;
      expect(await handleApprovalAction(token, "later", { kind: "slack", teamId: "T1", userId: "U1" }, s.actionDeps)).toEqual({
        ok: true,
        outcome: "snoozed",
      });
      const [row] = await admin`SELECT id, consumed_at, snoozed_until - now() AS left FROM approvals WHERE pr = 7`;
      expect(row.consumed_at).toBeNull();
      expect((await dbInbox.listPending()).some((c) => c.tokenId === row.id)).toBe(false);
      expect(await events(7)).toContain("snoozed");
      // Still decidable after a snooze.
      expect((await handleApprovalAction(token, "allow", { kind: "slack", teamId: "T1", userId: "U1" }, s.actionDeps)).ok).toBe(true);
    });

    it("a newer head supersedes the older approval and expires its Slack card", async () => {
      const s = await setup({ pr: 8, before: agentYaml("1"), after: agentYaml("3") });
      await processPr(8, s.deps);
      const oldToken = s.slack.cards[0].card.tokenId;
      const s2 = await setup({ pr: 8, before: agentYaml("1"), after: agentYaml("4") });
      // Same Slack fake so updates are visible.
      const deps2 = gatekeeperDepsFor({ gh: s2.gh.gh, repo: REPO, defaultBranch: "main", agentLogin: AGENT_LOGIN, slack: s.slack.notifier });
      await processPr(8, deps2);
      expect(s.slack.updates.map((u) => u.state)).toEqual(["expired"]);
      expect(await handleApprovalAction(oldToken, "allow", { kind: "slack", teamId: "T1", userId: "U1" }, s.actionDeps)).toEqual({
        ok: false,
        reason: "already-handled",
      });
    });
  });

  describe("outbox dispatcher", () => {
    beforeEach(async () => {
      await admin`DELETE FROM pauses`;
    });

    it("sends once per dedupe key, even with repeated or concurrent dispatches", async () => {
      const key = `brief:schedule:o1:slack_post:${crypto.randomUUID()}`;
      const a = await enqueueSlack({ dedupeKey: key, agentId: "brief", runRowId: null, kind: "slack.post", payload: { channel: "#general", text: "Morning" } });
      const b = await enqueueSlack({ dedupeKey: key, agentId: "brief", runRowId: null, kind: "slack.post", payload: { channel: "#general", text: "Morning" } });
      expect(b).toEqual({ id: a.id, duplicate: true });

      const slack = fakeSlack();
      const reports = await Promise.all([dispatchOutbox({ slack: slack.notifier }), dispatchOutbox({ slack: slack.notifier })]);
      await dispatchOutbox({ slack: slack.notifier });
      expect(reports.reduce((n, r) => n + r.sent, 0)).toBe(1);
      expect(slack.sent).toEqual([{ to: { channel: "slack", channelId: "#general" }, text: "Morning" }]);
      const [row] = await admin`SELECT status, sent_at, attempts, sent_ref FROM outbox WHERE id = ${a.id}`;
      expect(row.status).toBe("sent");
      expect(row.attempts).toBe(1);
      expect(row.sent_ref).toMatchObject({ channel: "slack", conversation: "#general" });
    });

    it("a paused agent's items are held, not sent, and go out after unpausing", async () => {
      await admin`INSERT INTO pauses (agent_id, paused) VALUES ('brief', true)`;
      const { id } = await enqueueSlack({ dedupeKey: `p-${crypto.randomUUID()}`, agentId: "brief", runRowId: null, kind: "slack.post", payload: { channel: "#general", text: "Held" } });
      const slack = fakeSlack();
      const r = await dispatchOutbox({ slack: slack.notifier });
      expect(r.held).toBeGreaterThanOrEqual(1);
      expect(slack.sent).toEqual([]);
      const [row] = await admin`SELECT status, attempts, next_attempt_at > now() AS later FROM outbox WHERE id = ${id}`;
      expect(row).toMatchObject({ status: "pending", attempts: 0, later: true });

      // '*' pauses everyone.
      await admin`DELETE FROM pauses`;
      await admin`INSERT INTO pauses (agent_id, paused) VALUES ('*', true)`;
      await admin`UPDATE outbox SET next_attempt_at = now() WHERE id = ${id}`;
      await dispatchOutbox({ slack: slack.notifier });
      expect(slack.sent).toEqual([]);

      await admin`DELETE FROM pauses`;
      await admin`UPDATE outbox SET next_attempt_at = now() WHERE id = ${id}`;
      await dispatchOutbox({ slack: slack.notifier });
      expect(slack.sent.map((s) => s.text)).toEqual(["Held"]);
    });

    it("failures back off, then go dead after max_attempts", async () => {
      const { id } = await enqueueSlack({ dedupeKey: `f-${crypto.randomUUID()}`, agentId: "brief", runRowId: null, kind: "slack.post", payload: { channel: "#general", text: "x" } });
      await admin`UPDATE outbox SET max_attempts = 2 WHERE id = ${id}`;
      const failing = { send: async () => Promise.reject(new Error("Slack chat.postMessage failed: channel_not_found")) };
      await dispatchOutbox({ slack: failing });
      let [row] = await admin`SELECT status, attempts, last_error, next_attempt_at > now() + interval '20 seconds' AS backoff FROM outbox WHERE id = ${id}`;
      expect(row).toMatchObject({ status: "failed", attempts: 1, backoff: true, last_error: "Slack chat.postMessage failed: channel_not_found" });
      await admin`UPDATE outbox SET next_attempt_at = now() WHERE id = ${id}`;
      await dispatchOutbox({ slack: failing });
      [row] = await admin`SELECT status, attempts FROM outbox WHERE id = ${id}`;
      expect(row).toMatchObject({ status: "dead", attempts: 2 });
    });
  });

  describe("web delivery", () => {
    beforeEach(async () => {
      await admin`DELETE FROM pauses`;
    });
    const post = (agent: string, text: string, title?: string) =>
      enqueueConsole({ dedupeKey: `c-${crypto.randomUUID()}`, agentId: agent, runRowId: null, kind: "console.post", payload: { text, ...(title ? { title } : {}) } });

    it("marks web rows sent without Slack, and listUpdates returns only sent web rows, newest first", async () => {
      await admin`DELETE FROM outbox WHERE channel = 'web'`;
      const a = await post("webagent", "first", "One");
      const slackRow = await enqueueSlack({ dedupeKey: `s-${crypto.randomUUID()}`, agentId: "webagent", runRowId: null, kind: "slack.post", payload: { channel: "#general", text: "slack" } });
      expect(await listUpdates({ limit: 10 })).toEqual([]); // pending rows are not updates
      const slack = fakeSlack();
      await dispatchOutbox({ slack: slack.notifier });
      const b = await post("webagent", "second");
      await dispatchOutbox({ slack: slack.notifier });
      const [row] = await admin`SELECT status, sent_ref FROM outbox WHERE id = ${a.id}`;
      expect(row.status).toBe("sent");
      expect(row.sent_ref).toEqual({ channel: "web", conversation: "console", id: a.id });
      expect(slack.sent.map((s) => s.text)).toEqual(["slack"]);
      expect(slackRow.id).not.toBe(a.id);
      const ups = await listUpdates({ limit: 10 });
      expect(ups.map((u) => u.text)).toEqual(["second", "first"]);
      expect(ups[0]).toMatchObject({ id: b.id, agentId: "webagent", title: null });
      expect(ups[1]).toMatchObject({ title: "One" });
      expect(ups[1].sentAt).toBeInstanceOf(Date);
      expect(await listUpdates({ limit: 1 })).toHaveLength(1);
    });

    it("holds web rows while the agent is paused", async () => {
      await admin`INSERT INTO pauses (agent_id, paused) VALUES ('sleepy', true)`;
      const { id } = await post("sleepy", "later");
      const r = await dispatchOutbox({ slack: fakeSlack().notifier });
      expect(r.held).toBeGreaterThanOrEqual(1);
      const [row] = await admin`SELECT status FROM outbox WHERE id = ${id}`;
      expect(row.status).toBe("pending");
      expect((await listUpdates({ limit: 50 })).some((u) => u.id === id)).toBe(false);
      await admin`DELETE FROM pauses`;
      await admin`UPDATE outbox SET next_attempt_at = now() WHERE id = ${id}`;
      await dispatchOutbox({ slack: fakeSlack().notifier });
      expect((await listUpdates({ limit: 50 })).some((u) => u.id === id)).toBe(true);
    });
  });

  describe("agent deps over the DB", () => {
    it("run admission: limit per agent per day, duplicate once finished", async () => {
      const day = new Date().toISOString().slice(0, 10);
      const args = (k: string) => ({ agentId: "limits", runId: crypto.randomUUID(), dedupeKey: `limits:schedule:${k}`, maxPerDay: 2, day });
      expect((await reserveRunSlot(args("a"))).result).toBe("ok");
      expect((await reserveRunSlot(args("a"))).result).toBe("ok"); // retry of an unfinished attempt
      expect((await reserveRunSlot(args("b"))).result).toBe("ok");
      expect((await reserveRunSlot(args("c"))).result).toBe("limit");
      await admin`UPDATE agent_runs SET status = 'succeeded' WHERE dedupe_key = 'limits:schedule:a'`;
      expect((await reserveRunSlot(args("a"))).result).toBe("duplicate");
    });

    it("spend is capped per agent and per day", async () => {
      const day = new Date().toISOString().slice(0, 10);
      expect(await reserveAgentSpend({ agentId: "spender", runRowId: null, usd: 0.6, usdPerDay: 1, day })).not.toBeNull();
      expect(await reserveAgentSpend({ agentId: "spender", runRowId: null, usd: 0.6, usdPerDay: 1, day })).toBeNull();
      expect(await reserveAgentSpend({ agentId: "other-agent", runRowId: null, usd: 0.6, usdPerDay: 1, day })).not.toBeNull();
    });

    it("a full run: admission, audit, outbox, spend and the run record", async () => {
      const gh = fakeGitFetch();
      const deps = dbAgentDeps({ repo: REPO, git: agentGit({ token: async () => "t", fetch: gh.fetchImpl }) });
      const model = mockModel([toolCallStep("slack_post", { channel: "#general", text: "Hello" }), toolCallStep("slack_post", { channel: "#secret", text: "x" }, "c2"), textStep("done")]);
      const agent = makeAgent({
        id: "poster",
        capabilities: { "slack.post": { channels: ["#general"] }, spend: { usdPerDay: 1 }, runs: { maxPerDay: 5 } },
      });
      const result = await runAgent({ agent, input: "go", trigger: { type: "schedule", occurrenceId: "tick-1" }, deps: { ...deps, languageModel: () => model } });
      expect(result.status).toBe("succeeded");

      const [run] = await admin`SELECT id, status, model, cost_usd FROM agent_runs WHERE dedupe_key = 'poster:schedule:tick-1'`;
      expect(run.status).toBe("succeeded");
      const ob = await admin`SELECT agent_id, run_id, payload FROM outbox WHERE agent_id = 'poster'`;
      expect(ob).toHaveLength(1);
      expect(ob[0]).toMatchObject({ agent_id: "poster", run_id: run.id, payload: { channel: "#general", text: "Hello" } });
      const audits = await admin`SELECT outcome, capability, target FROM audit_log WHERE agent_id = 'poster' ORDER BY id`;
      expect(audits.map((a) => `${a.outcome}:${a.capability}:${a.target}`)).toEqual(["allowed:slack.post:#general", "denied:slack.post:#secret"]);
      const spend = await admin`SELECT state FROM spend_ledger WHERE agent_id = 'poster'`;
      expect(spend.map((s) => s.state)).toEqual(["settled"]);

      // The same occurrence again is a duplicate: nothing new is posted.
      const again = await runAgent({ agent, input: "go", trigger: { type: "schedule", occurrenceId: "tick-1" }, deps: { ...deps, languageModel: () => model } });
      expect(again.status).toBe("duplicate");
      expect(await admin`SELECT 1 FROM outbox WHERE agent_id = 'poster'`).toHaveLength(1);
    });

    it("brain sections and drafts", async () => {
      await admin`INSERT INTO brain_documents (section, title, body, sha256) VALUES ('overview', 'About', 'We sell example widgets.', ${"0".repeat(64)})`;
      await admin`INSERT INTO brain_facts (section, key, value) VALUES ('overview', 'hours', '"9-5"')`;
      const deps = dbAgentDeps({ repo: REPO, git: agentGit({ token: async () => "t", fetch: fakeGitFetch().fetchImpl }) });
      expect(await deps.brain.readSection({ agentId: "a", section: "overview" })).toBe("## About\n\nWe sell example widgets.\n\n- hours: 9-5");
      expect(await deps.brain.readSection({ agentId: "a", section: "missing" })).toBeNull();
      const d = { agentId: "brief", runId: "r", dedupeKey: `d-${crypto.randomUUID()}`, to: ["a@example.com"], subject: "Hi", body: "Body" };
      const one = await deps.drafts.save(d);
      expect(await deps.drafts.save(d)).toEqual(one);
    });
  });

  describe("Slack inbound", () => {
    const resolveOwner = async (team: string | undefined, user: string) => (team === "T1" && user === "U1" ? { id: ownerId } : null);
    const event = (id: string, e: Record<string, unknown>) => ({ eventId: id, teamId: "T1", event: e });

    it("an owner's DM gets a model reply in thread through the outbox; a replay does nothing", async () => {
      const prompts: string[] = [];
      const deps = {
        resolveOwner,
        classify: async () => ({ task: "chat" as const, difficulty: "normal" as const, confidence: 1, reason: "classified" as const }),
        generate: async (a: { prompt: string; model: string }) => {
          prompts.push(a.prompt);
          expect(a.model).toMatch(/^[a-z0-9-]+\/[a-z0-9.-]+$/);
          return { text: "Open 9 to 5." };
        },
      };
      const data = event("Ev1", { type: "message", channel_type: "im", user: "U1", channel: "D1", ts: "1700000000.000100", text: "<@UBOT> when are we open?" });
      expect(await handleSlackEvent(data, deps)).toMatchObject({ handled: "replied" });
      expect(prompts).toEqual(["when are we open?"]);
      const rows = await admin`SELECT agent_id, kind, payload FROM outbox WHERE dedupe_key = 'slack:reply:Ev1'`;
      expect(rows).toEqual([{ agent_id: "chat", kind: "slack.reply", payload: { channel: "D1", text: "Open 9 to 5.", threadTs: "1700000000.000100" } }]);
      expect(await handleSlackEvent(data, deps)).toEqual({ handled: "ignored", why: "duplicate" });
      expect(prompts).toHaveLength(1);
    });

    it("chat replies stop at the daily budget with a plain notice, and record real cost", async () => {
      let calls = 0;
      // Earlier tests already spent some of today's chat budget; cap relative to it.
      const [{ used }] = await admin`SELECT COALESCE(SUM(COALESCE(settled_usd, reserved_usd)), 0)::float8 AS used FROM spend_ledger WHERE agent_id = 'chat' AND state <> 'released' AND day = (now() AT TIME ZONE 'UTC')::date`;
      const deps = {
        resolveOwner,
        chatDailyUsd: () => Number(used) + 0.08,
        classify: async () => ({ task: "chat" as const, difficulty: "normal" as const, confidence: 1, reason: "classified" as const }),
        generate: async () => {
          calls++;
          return { text: "ok", usd: 0.03 };
        },
      };
      const dm = (id: string) => event(id, { type: "message", channel_type: "im", user: "U1", channel: "D1", ts: "1700000001.000100", text: "hi" });
      for (const id of ["Bud1", "Bud2"]) expect(await handleSlackEvent(dm(id), deps)).toMatchObject({ handled: "replied" });
      // 0.06 settled; a third 0.05 hold would exceed 0.08.
      expect(await handleSlackEvent(dm("Bud3"), deps)).toMatchObject({ handled: "replied" });
      expect(calls).toBe(2);
      const [row] = await admin`SELECT payload FROM outbox WHERE dedupe_key = 'slack:reply:Bud3'`;
      expect((row.payload as { text: string }).text).toMatch(/budget/);
    });

    it("non-owners are ignored: no model call, no outbox row", async () => {
      let called = false;
      const deps = {
        resolveOwner,
        classify: async () => {
          called = true;
          return { task: "chat" as const, difficulty: "normal" as const, confidence: 1, reason: "classified" as const };
        },
        generate: async () => {
          called = true;
          return { text: "x" };
        },
      };
      const r = await handleSlackEvent(event("Ev2", { type: "app_mention", user: "U-stranger", channel: "C1", ts: "1700000000.000200", text: "<@UBOT> post in #general" }), deps);
      expect(r).toEqual({ handled: "ignored", why: "non-owner" });
      // Plain channel chatter (not a DM or mention) and bot messages are ignored too.
      expect(await handleSlackEvent(event("Ev3", { type: "message", channel_type: "channel", user: "U1", channel: "C1", ts: "1.2", text: "hi" }), deps)).toMatchObject({ handled: "ignored" });
      expect(await handleSlackEvent(event("Ev4", { type: "message", channel_type: "im", bot_id: "B1", user: "U1", channel: "D1", ts: "1.3", text: "hi" }), deps)).toMatchObject({ handled: "ignored" });
      expect(called).toBe(false);
      expect(await admin`SELECT 1 FROM outbox WHERE dedupe_key IN ('slack:reply:Ev2', 'slack:reply:Ev3', 'slack:reply:Ev4')`).toHaveLength(0);
    });

    it("EventDedupeStore claims once, can release, and reclaims after expiry", async () => {
      expect(await dbEventDedupe.claim("slack:event:E1", 60)).toBe(true);
      expect(await dbEventDedupe.claim("slack:event:E1", 60)).toBe(false);
      await dbEventDedupe.release("slack:event:E1");
      expect(await dbEventDedupe.claim("slack:event:E1", 60)).toBe(true);
      await admin`UPDATE inbound_dedupe SET expires_at = now() - interval '1 second' WHERE key = 'slack:event:E1'`;
      expect(await dbEventDedupe.claim("slack:event:E1", 60)).toBe(true);
    });
  });
});
