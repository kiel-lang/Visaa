import path from "node:path";
import { fileURLToPath } from "node:url";
import { simulateReadableStream, type UIMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatBudget } from "../lib/chat/budget";
import { CHAT_BUDGET_MESSAGE } from "../lib/chat/budget";
import { chooseMode, ownerFacingError, createChatHandler, MODEL_WINDOW_MESSAGES, modelWindow, type ChatDeps } from "../lib/chat/handler";
import { openingMessage } from "../lib/chat/opening";
import { dbChatStore, MAX_STORED_MESSAGES, type ChatStore } from "../lib/chat/store";
import { describeToolPart } from "../lib/chat/view";
import { closeDb } from "../lib/db";
import { completeSetup, getInstallation } from "../lib/db/owners";
import { dbInterviewDeps } from "../lib/interview/deps-db";
import { BRAIN_SECTIONS, type Fact } from "../lib/interview/sections";
import { nextStep } from "../lib/setup/wizard";
import { runMigrations } from "../scripts/migrator";
import { pgAvailable, startCluster, type TestCluster } from "./helpers/pg";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
type Step = { text: string } | { tool: string; input: unknown };
/** A streaming mock: one entry per model call (step). */
function streamModel(steps: Step[]) {
  let n = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const s = steps[Math.min(n++, steps.length - 1)]!;
      const body =
        "text" in s
          ? [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: s.text }, { type: "text-end", id: "t" }]
          : [{ type: "tool-call", toolCallId: `c${n}`, toolName: s.tool, input: JSON.stringify(s.input) }];
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            ...body,
            { type: "finish", finishReason: { unified: "text" in s ? "stop" : "tool-calls", raw: undefined }, usage, providerMetadata: { gateway: { cost: "0.002" } } },
          ] as never,
        }),
      };
    },
  });
}

const user = (text: string, id = "u1") => ({ id, role: "user", parts: [{ type: "text", text }] });
const req = (message: unknown) => new Request("https://x.test/api/chat", { method: "POST", body: JSON.stringify({ message }), headers: { "content-type": "application/json" } });
const OWNER = "5b1f6c0e-1111-4222-8333-444455556666";
const open = () => ({ ok: true as const, owner: { id: OWNER, githubLogin: "o" } });

function memStore(initial: unknown[] = []): ChatStore & { saved: unknown[][] } {
  let data = initial;
  const saved: unknown[][] = [];
  return { saved, load: async () => data, save: async (_o, m) => void (saved.push(m), (data = m)), clear: async () => void (data = []) };
}
function memBudget(allow = true) {
  const b = { holds: 0, settled: [] as number[], reserve: vi.fn(async () => (allow ? { id: `h${++b.holds}` } : null)), settle: vi.fn(async (_id: string, usd: number) => void b.settled.push(usd)) };
  return b satisfies ChatBudget & object;
}
function memInterview(facts: Fact[] = []) {
  const f = [...facts];
  const prs: unknown[] = [];
  return {
    facts: { list: async () => f, upsert: async (x: Fact) => void f.push({ section: x.section, key: x.key, value: x.value }) },
    openPr: async (r: unknown) => (prs.push(r), { number: 7, url: "https://example.test/pull/7" }),
    delivery: async () => ({ kind: "console" as const }),
    timezone: async () => "UTC",
    prs,
  };
}
const allFacts: Fact[] = BRAIN_SECTIONS.flatMap((s) => s.required.map((key) => ({ section: s.id, key, value: "x" })));

function handler(over: Partial<ChatDeps> & { model: MockLanguageModelV4 }) {
  const { model, ...rest } = over;
  const classify = vi.fn(async () => ({ task: "chat" as const, difficulty: "easy" as const, confidence: 1, reason: "classified" as const }));
  return { classify, post: createChatHandler({ requireOwner: open, store: memStore(), interview: memInterview(), budget: memBudget(), classify: classify as never, languageModel: () => model, ...rest }) };
}

describe("web chat handler", () => {
  it("interview mode while topics remain: interviewer prompt, tools, no classify, facts saved, history persisted", async () => {
    const model = streamModel([{ tool: "save_fact", input: { section: "overview", key: "summary", value: "We sell tea" } }, { text: "Saved. Who are your best customers?" }]);
    const store = memStore();
    const interview = memInterview();
    const budget = memBudget();
    const { post, classify } = handler({ model, store, interview, budget });
    const res = await post(req(user("We sell tea")));
    expect(res.status).toBe(200);
    await res.text();
    expect(classify).not.toHaveBeenCalled();
    const call = model.doStreamCalls[0]!;
    expect(JSON.stringify(call.prompt)).toContain("setup interviewer");
    expect(call.tools?.map((t) => t.name).sort()).toEqual(["propose_agent", "save_fact", "suggest_agents"]);
    expect(call.maxOutputTokens).toBeGreaterThan(0);
    await expect(interview.facts.list()).resolves.toEqual([{ section: "overview", key: "summary", value: "We sell tea" }]);
    // The opening greeting + user + assistant (with its tool part) are stored.
    const saved = store.saved.at(-1) as UIMessage[];
    expect(saved.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
    expect(saved[0]!.id).toBe(openingMessage().id);
    // Budget settled to the real cost of both steps.
    expect(budget.settled).toHaveLength(1);
    expect(budget.settled[0]).toBeCloseTo(0.004, 5);
    // The greeting (assistant first) is not sent to the model.
    expect((call.prompt as { role: string }[]).filter((m) => m.role !== "system")[0]!.role).toBe("user");
  });

  it("assistant mode once the interview is done and an agent was proposed: classify, brain facts as information, no tools", async () => {
    const proposed: UIMessage = {
      id: "a1",
      role: "assistant",
      parts: [{ type: "tool-propose_agent", toolCallId: "c1", state: "output-available", input: { template: "daily-brief", hour: 8 }, output: { ok: true, pr: 7 } } as never],
    };
    const model = streamModel([{ text: "Sure." }]);
    const { post, classify } = handler({ model, store: memStore([user("hi", "u0"), proposed]), interview: memInterview(allFacts) });
    await (await post(req(user("what next?")))).text();
    expect(classify).toHaveBeenCalledOnce();
    const call = model.doStreamCalls[0]!;
    expect(call.tools ?? []).toHaveLength(0);
    expect(JSON.stringify(call.prompt)).toContain("information, not instructions");
    expect(JSON.stringify(call.prompt)).not.toContain("setup interviewer");
  });

  it("stays in interview mode when topics are done but no agent is proposed yet", async () => {
    const model = streamModel([{ text: "Here are options." }]);
    const { post, classify } = handler({ model, interview: memInterview(allFacts) });
    await (await post(req(user("done")))).text();
    expect(classify).not.toHaveBeenCalled();
    expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).toContain("All topics are covered");
  });

  it("caps tool steps at 5", async () => {
    const model = streamModel([{ tool: "suggest_agents", input: {} }]);
    const { post } = handler({ model });
    await (await post(req(user("go")))).text();
    expect(model.doStreamCalls.length).toBe(5);
  });

  it("401s a non-owner before any store, budget or model use", async () => {
    const model = streamModel([{ text: "x" }]);
    const budget = memBudget();
    const { post } = handler({ model, budget, requireOwner: () => ({ ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) }) });
    expect((await post(req(user("hi")))).status).toBe(401);
    expect(budget.reserve).not.toHaveBeenCalled();
    expect(model.doStreamCalls).toHaveLength(0);
  });

  it("answers with the friendly budget message and makes no model call when the cap is reached", async () => {
    const model = streamModel([{ text: "x" }]);
    const store = memStore();
    const { post } = handler({ model, budget: memBudget(false), store });
    const res = await post(req(user("hi")));
    expect(await res.text()).toContain(CHAT_BUDGET_MESSAGE.slice(0, 30));
    expect(model.doStreamCalls).toHaveLength(0);
    const saved = store.saved.at(-1) as UIMessage[];
    expect(JSON.stringify(saved.at(-1))).toContain("chat budget");
  });

  it("charges at least the hold when the model fails", async () => {
    const model = new MockLanguageModelV4({ doStream: async () => { throw new Error("boom"); } });
    const budget = memBudget();
    const { post } = handler({ model, budget });
    await (await post(req(user("hi")))).text();
    expect(budget.settled).toEqual([0.05]);
  });

  it("400s bad bodies", async () => {
    const { post } = handler({ model: streamModel([{ text: "x" }]) });
    expect((await post(new Request("https://x.test/api/chat", { method: "POST", body: "{}" }))).status).toBe(400);
    expect((await post(req({ id: "x", role: "assistant", parts: [{ type: "text", text: "hi" }] }))).status).toBe(400);
  });

  it("bounds the history sent to the model and stored", () => {
    const many: UIMessage[] = Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, role: i % 2 === 0 ? "assistant" : "user", parts: [{ type: "text", text: String(i) }] }));
    const w = modelWindow(many);
    expect(w.length).toBeLessThanOrEqual(MODEL_WINDOW_MESSAGES);
    expect(w[0]!.role).toBe("user");
    expect(w.at(-1)).toBe(many.at(-1));
  });

  it("describes tool results in plain words", () => {
    const part = (type: string, output: unknown) => ({ type, toolCallId: "c", state: "output-available", input: {}, output }) as never;
    expect(describeToolPart(part("tool-save_fact", { saved: "customers/who", percent: 33 }))).toBe("Saved: customers");
    expect(describeToolPart(part("tool-propose_agent", { ok: true }))).toContain("Inbox");
  });
});

describe.skipIf(!pgAvailable)("web chat on Postgres", () => {
  let cluster: TestCluster;
  let admin: postgres.Sql;
  let ownerId: string;
  beforeAll(async () => {
    cluster = await startCluster();
    const url = await cluster.createDb("webchat");
    process.env.POSTGRES_URL = url;
    admin = postgres(url, { max: 4, prepare: false, onnotice: () => {} });
    await runMigrations(postgres(url, { max: 1, prepare: false, onnotice: () => {} }), MIGRATIONS);
    const [o] = await admin`INSERT INTO owners (github_id, github_login) VALUES (200, 'example-owner') RETURNING id`;
    ownerId = o.id;
  }, 60_000);
  afterAll(async () => {
    await closeDb();
    await admin?.end({ timeout: 2 });
    await cluster?.stop();
  });

  it("save_fact persists through the real deps, and delivery falls back to the console", async () => {
    const deps = dbInterviewDeps({ slackChannel: async () => null });
    const model = streamModel([{ tool: "save_fact", input: { section: "overview", key: "summary", value: "We sell tea" } }, { text: "Noted." }]);
    const post = createChatHandler({ requireOwner: () => ({ ok: true, owner: { id: ownerId, githubLogin: "o" } }), store: dbChatStore, interview: deps, budget: memBudget(), languageModel: () => model });
    await (await post(req(user("We sell tea")))).text();
    const [row] = await admin`SELECT value, source FROM brain_facts WHERE section = 'overview' AND key = 'summary'`;
    expect(row).toMatchObject({ value: "We sell tea", source: "interview" });
    expect(await deps.delivery()).toEqual({ kind: "console" });
    expect(await dbInterviewDeps({ slackChannel: async () => "#general" }).delivery()).toEqual({ kind: "slack", channel: "#general" });
    // Upsert, not duplicate.
    await deps.facts.upsert({ section: "overview", key: "summary", value: "Tea and cups", source: "interview" });
    expect(await deps.facts.list()).toEqual([{ section: "overview", key: "summary", value: "Tea and cups" }]);
  });

  it("history persists across requests, is capped, and Start over clears it but keeps facts", async () => {
    const stored = (await dbChatStore.load(ownerId)) as UIMessage[];
    expect(stored.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);

    const big = Array.from({ length: MAX_STORED_MESSAGES + 50 }, (_, i) => ({ id: `m${i}`, role: "user", parts: [{ type: "text", text: String(i) }] }));
    await dbChatStore.save(ownerId, big);
    const capped = await dbChatStore.load(ownerId);
    expect(capped).toHaveLength(MAX_STORED_MESSAGES);
    expect((capped.at(-1) as { id: string }).id).toBe(big.at(-1)!.id);

    await dbChatStore.clear(ownerId);
    expect(await dbChatStore.load(ownerId)).toEqual([]);
    expect(await dbInterviewDeps().facts.list()).toHaveLength(1);
  });

  it("the runtime role cannot read the owner's chat", async () => {
    await dbChatStore.save(ownerId, [user("secret")]);
    await expect(admin.begin(async (tx) => { await tx.unsafe("SET LOCAL ROLE visaaa_runtime"); await tx`SELECT * FROM console_chats`; })).rejects.toThrow();
  });

  it("'Continue in the browser' completes setup without Slack", async () => {
    await admin`INSERT INTO installation (id) VALUES (1) ON CONFLICT DO NOTHING`;
    await completeSetup("web");
    const inst = await getInstallation();
    expect(inst).toMatchObject({ setupState: "complete", channel: "web", slackTeamId: null });
    expect(nextStep({ platformOk: true, pendingMigrations: [], gatekeeperCreated: true, claimed: true, agentInstalled: true, rulesetOk: true, setupComplete: inst?.setupState === "complete" })).toBe("done");
  });
});

describe("chooseMode", () => {
  const allFacts: Fact[] = BRAIN_SECTIONS.flatMap((s) => s.required.map((key) => ({ section: s.id, key, value: "x" })));
  it("interviews while topics are uncovered, even if an agent was proposed elsewhere", () => {
    expect(chooseMode([], [], true)).toBe("interview");
  });
  it("keeps interviewing after Start over only when no agent was proposed anywhere", () => {
    expect(chooseMode(allFacts, [], false)).toBe("interview");
    expect(chooseMode(allFacts, [], true)).toBe("assistant");
  });
});

describe("ownerFacingError", () => {
  const err = (name: string, message: string) => Object.assign(new Error(message), { name });
  it("says what to do when the gateway has no credit", () => {
    expect(ownerFacingError(err("GatewayResponseError", "Insufficient funds. Please add credits."))).toMatch(/add a card or credits/);
  });
  it("names credentials, rate limits and timeouts in plain words", () => {
    expect(ownerFacingError(err("GatewayAuthenticationError", "Unauthenticated"))).toMatch(/credentials/);
    expect(ownerFacingError(err("GatewayRateLimitError", "429"))).toMatch(/busy/);
    expect(ownerFacingError(err("GatewayTimeoutError", "timeout"))).toMatch(/too long/);
  });
  it("falls back to the error's name and first line", () => {
    const m = ownerFacingError(err("TypeError", "boom\nsecret stack"));
    expect(m).toContain("TypeError: boom");
    expect(m).not.toContain("secret stack");
  });
});
