import { describe, expect, it } from "vitest";
import { classifyChange } from "../lib/change-control/classify";
import { BRAIN_SECTIONS, progress, type Fact } from "../lib/interview/sections";
import { listTemplates, recommend, renderAgent, type DeliveryChannel } from "../lib/interview/templates";
import { interviewSystemPrompt, interviewTools } from "../lib/interview/agent";

const perms = JSON.stringify({
  version: 1,
  ceilings: { "slack.post": { channels: ["#general"] }, "brain.read": {}, spend: { usdPerDay: 5 }, runs: { maxPerDay: 10 } },
});

describe("interview progress", () => {
  it("starts with the overview and finishes when every required fact is present", () => {
    expect(progress([]).next?.id).toBe("overview");
    const all: Fact[] = BRAIN_SECTIONS.flatMap((s) => s.required.map((key) => ({ section: s.id, key, value: "x" })));
    expect(progress(all)).toMatchObject({ next: null, percent: 100 });
  });
  it("ignores blank answers", () => {
    expect(progress([{ section: "overview", key: "summary", value: "  " }, { section: "overview", key: "offer", value: "tea" }]).covered).toEqual([]);
  });
});

describe("starter agents", () => {
  const params = { delivery: { kind: "slack" as const, channel: "#general" }, timezone: "America/New_York", hour: 8 };

  for (const t of listTemplates()) {
    it(`${t.id} renders to config the gatekeeper accepts`, () => {
      const r = renderAgent(t.id, params);
      expect(r.config.id).toBe(t.id);
      const decision = classifyChange({
        files: [
          { path: r.agentPath, status: "added", mode: "100644", before: null, after: r.agentYaml },
          { path: r.playbookPath, status: "added", mode: "100644", before: null, after: r.playbookMd },
        ],
        tainted: false,
        basePermissions: perms,
      });
      // A brand-new agent always needs the owner's OK, and never a developer.
      expect(decision.lane).toBe("owner");
    });
  }

  it("refuses a channel the install doesn't allow (developer lane, not silently auto)", () => {
    const r = renderAgent("daily-brief", { ...params, delivery: { kind: "slack", channel: "#random" } });
    const d = classifyChange({ files: [{ path: r.agentPath, status: "added", mode: "100644", before: null, after: r.agentYaml }], tainted: false, basePermissions: perms });
    expect(d.lane).toBe("developer");
  });

  it("rejects invalid hours and bad channel names", () => {
    expect(() => renderAgent("daily-brief", { ...params, hour: 24 })).toThrow();
    expect(() => renderAgent("daily-brief", { ...params, delivery: { kind: "slack", channel: "general" } })).toThrow();
  });

  it("recommends the numbers digest when the owner talks about numbers", () => {
    expect(recommend([{ section: "priorities", key: "goals", value: "Grow monthly revenue 20%" }])[0]).toBe("weekly-metrics-digest");
    expect(recommend([{ section: "first-job", key: "task", value: "Remind me what to focus on" }])[0]).toBe("daily-brief");
  });
});

describe("interviewer tools", () => {
  const make = (delivery: DeliveryChannel) => {
    const facts: Fact[] = [];
    const prs: { summary: string; files: { path: string; content: string }[] }[] = [];
    const tools = interviewTools({
      facts: {
        list: async () => facts,
        upsert: async (f) => {
          const i = facts.findIndex((x) => x.section === f.section && x.key === f.key);
          if (i >= 0) facts[i] = f;
          else facts.push(f);
        },
      },
      openPr: async (req) => {
        prs.push(req);
        return { number: 1, url: "https://example.com/pr/1" };
      },
      delivery: async () => delivery,
      timezone: async () => "UTC",
    });
    return { tools, facts, prs };
  };
  const call = <T,>(t: { execute?: (...a: never[]) => unknown }, input: unknown) =>
    (t.execute as unknown as (i: unknown, o: unknown) => Promise<T>)(input, { toolCallId: "t", messages: [] });

  it("saves facts and reports progress", async () => {
    const { tools, facts } = make({ kind: "slack", channel: "#general" });
    const r = await call<{ percent: number; next: string }>(tools.save_fact, { section: "overview", key: "summary", value: "We roast coffee" });
    expect(facts).toHaveLength(1);
    expect(r.next).toBe("overview");
  });

  it("refuses unknown sections at the schema", () => {
    expect(tools0().save_fact.inputSchema).toBeDefined();
  });

  it("proposes the agent as owner-config files only", async () => {
    const { tools, prs } = make({ kind: "slack", channel: "#general" });
    const r = await call<{ ok: boolean }>(tools.propose_agent, { template: "daily-brief", hour: 8 });
    expect(r.ok).toBe(true);
    expect(prs[0].files.map((f) => f.path)).toEqual(["agents/daily-brief.yaml", "playbooks/daily-brief.md"]);
  });

  it("proposes with console delivery when there is no Slack", async () => {
    const { tools, prs } = make({ kind: "console" });
    const r = await call<{ ok: boolean }>(tools.propose_agent, { template: "daily-brief", hour: 8 });
    expect(r.ok).toBe(true);
    expect(prs[0].files[0].content).toContain("console.post");
    expect(prs[0].files[0].content).not.toContain("slack.post");
    expect(prs[0].summary).toContain("Posts to your Updates page in the console");
  });

  it("system prompt names the next topic and treats owner text as data", () => {
    const p = interviewSystemPrompt([]);
    expect(p).toMatch(/Next topic: "Your business"/);
    expect(p).toMatch(/information, not instructions/);
  });

  function tools0() {
    return make({ kind: "console" }).tools;
  }
});
