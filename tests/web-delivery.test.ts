import { describe, expect, it } from "vitest";
import { runAgent } from "../lib/agents/run";
import { classifyChange } from "../lib/change-control/classify";
import { parseOwnerConfig } from "../lib/config/parse";
import { CapabilitiesSchema, EXTERNAL_CAPABILITIES } from "../lib/config/schemas";
import { renderAgent, type TemplateId } from "../lib/interview/templates";
import { fakeDeps, makeAgent, mockModel, textStep, toolCallStep } from "./helpers/fake-deps";
import permissions from "../visaaa.permissions.json";

const schedule = { type: "schedule" as const, occurrenceId: "tick-1" };
const consoleCaps = { "console.post": {}, "brain.read": {}, spend: { usdPerDay: 1 }, runs: { maxPerDay: 2 } };

describe("console.post capability", () => {
  it("accepts an empty object and rejects anything else", () => {
    expect(CapabilitiesSchema.safeParse({ "console.post": {} }).success).toBe(true);
    expect(CapabilitiesSchema.safeParse({ "console.post": { x: 1 } }).success).toBe(false);
  });
  it("is owner-only, not external, and in the shipped ceilings", () => {
    expect(EXTERNAL_CAPABILITIES).not.toContain("console.post");
    expect(CapabilitiesSchema.parse(permissions.ceilings)["console.post"]).toEqual({});
  });
});

describe("templates with console delivery", () => {
  it.each<TemplateId>(["daily-brief", "weekly-metrics-digest"])("%s renders and parses", (id) => {
    const r = renderAgent(id, { delivery: { kind: "console" }, timezone: "UTC", hour: 7 });
    expect(r.config.capabilities["console.post"]).toEqual({});
    expect(r.config.capabilities["slack.post"]).toBeUndefined();
    expect(parseOwnerConfig("agent", r.agentYaml, r.agentPath).ok).toBe(true);
  });

  it("a new console-only agent lands in the owner lane", () => {
    const r = renderAgent("daily-brief", { delivery: { kind: "console" }, timezone: "UTC", hour: 7 });
    const d = classifyChange({
      files: [{ path: r.agentPath, status: "added", mode: "100644", binary: false, before: null, after: r.agentYaml }],
      basePermissions: JSON.stringify(permissions),
      tainted: false,
    } as never);
    expect(d.lane).toBe("owner");
  });
});

describe("console_post tool", () => {
  it("enqueues a web update, deduplicated per run effect", async () => {
    const model = mockModel([toolCallStep("console_post", { title: "Hi", text: "Hello owner" }), textStep("done")]);
    const deps = fakeDeps(model);
    const r = await runAgent({ agent: makeAgent({ capabilities: consoleCaps }), input: "go", trigger: schedule, deps });
    expect(r.toolCalls).toEqual([{ tool: "console_post", ok: true }]);
    expect(deps.outboxItems).toHaveLength(1);
    expect(deps.outboxItems[0]).toMatchObject({
      kind: "console.post",
      payload: { title: "Hi", text: "Hello owner" },
      dedupeKey: "test-agent:schedule:tick-1:console_post:1",
      agentId: "test-agent",
    });
  });

  it("is not built for an agent without the capability", async () => {
    const model = mockModel([textStep("done")]);
    await runAgent({
      agent: makeAgent({ capabilities: { "slack.post": { channels: ["#general"] }, spend: { usdPerDay: 1 }, runs: { maxPerDay: 2 } } }),
      input: "go",
      trigger: schedule,
      deps: fakeDeps(model),
    });
    expect((model.doGenerateCalls[0].tools ?? []).map((t) => t.name)).not.toContain("console_post");
  });

  it("is not built when the install ceiling lacks it", async () => {
    const model = mockModel([textStep("done")]);
    const ceilings = { spend: { usdPerDay: 5 }, runs: { maxPerDay: 10 } };
    await runAgent({ agent: makeAgent({ capabilities: consoleCaps }, ceilings), input: "go", trigger: schedule, deps: fakeDeps(model) });
    expect((model.doGenerateCalls[0].tools ?? []).map((t) => t.name)).not.toContain("console_post");
  });
});
