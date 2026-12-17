import { MockLanguageModelV4 } from "ai/test";
import { AgentConfigSchema, type Capabilities } from "../../lib/config/schemas";
import type { AgentDeps, AuditEntry, OutboxItem, PullRequestRequest, RunRecord } from "../../lib/agents/deps";
import type { LoadedAgent } from "../../lib/agents/load";

type GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

export function toolCallStep(toolName: string, input: unknown, id = `call-${toolName}`): GenerateResult {
  return {
    content: [{ type: "tool-call", toolCallId: id, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls", raw: undefined },
    usage,
    warnings: [],
    providerMetadata: { gateway: { cost: "0.001" } },
  };
}

export function textStep(text: string): GenerateResult {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: undefined },
    usage,
    warnings: [],
    providerMetadata: { gateway: { cost: "0.001" } },
  };
}

export function mockModel(steps: GenerateResult[]) {
  return new MockLanguageModelV4({ doGenerate: steps });
}

export type FakeDeps = AgentDeps & {
  audits: AuditEntry[];
  outboxItems: OutboxItem[];
  prs: PullRequestRequest[];
  records: RunRecord[];
  drafts_: unknown[];
  settled: { reservationId: string; usd: number }[];
  paused: boolean;
  runCount: number;
  model: MockLanguageModelV4;
};

export function fakeDeps(model: MockLanguageModelV4, overrides: Partial<AgentDeps> = {}): FakeDeps {
  const d: FakeDeps = {
    audits: [],
    outboxItems: [],
    prs: [],
    records: [],
    drafts_: [],
    settled: [],
    paused: false,
    runCount: 0,
    model,
    outbox: {
      enqueue: async (item) => {
        const dup = d.outboxItems.some((i) => i.dedupeKey === item.dedupeKey);
        if (!dup) d.outboxItems.push(item);
        return { id: `ob-${d.outboxItems.length}`, duplicate: dup };
      },
    },
    ledger: {
      reserveRun: async ({ maxPerDay }) => (d.runCount >= maxPerDay ? "limit" : (d.runCount++, "ok")),
      reserveSpend: async ({ usd, usdPerDay }) => (usd <= usdPerDay ? { ok: true, reservationId: "res-1" } : { ok: false }),
      settleSpend: async (s) => {
        d.settled.push(s);
      },
    },
    isPaused: async () => d.paused,
    audit: async (e) => {
      d.audits.push(e);
    },
    brain: {
      readSection: async ({ section }) => (section === "overview" ? "We sell handmade example widgets." : null),
    },
    drafts: {
      save: async (draft) => {
        d.drafts_.push(draft);
        return { id: `draft-${d.drafts_.length}` };
      },
    },
    openPr: async (req) => {
      d.prs.push(req);
      return { number: d.prs.length, url: `https://github.test/pr/${d.prs.length}` };
    },
    recordRun: async (r) => {
      d.records.push(r);
    },
    languageModel: () => model,
    fetch: async () => {
      throw new Error("network disabled in tests");
    },
    now: () => new Date("2026-12-12T08:00:00Z"),
    newId: () => "run-1",
    ...overrides,
  };
  return d;
}

export const CEILINGS: Capabilities = {
  "slack.post": { channels: ["#general", "#ops"] },
  "console.post": {},
  "email.draft": {},
  "email.send": { domains: ["example.com"] },
  "web.fetch": { domains: ["example.com", "*.example.org"] },
  "brain.read": {},
  "propose-change": {},
  spend: { usdPerDay: 5 },
  runs: { maxPerDay: 10 },
};

export function makeAgent(raw: Record<string, unknown>, ceilings: Capabilities = CEILINGS): LoadedAgent {
  const config = AgentConfigSchema.parse({
    id: "test-agent",
    name: "Test agent",
    purpose: "Testing",
    task: "agent.tools",
    trigger: { type: "schedule", cron: "0 8 * * *" },
    ...raw,
  });
  return { config, playbook: null, ceilings };
}
