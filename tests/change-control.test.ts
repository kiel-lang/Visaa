import { describe, expect, it } from "vitest";
import { classifyChange } from "../lib/change-control/classify";
import type { ChangedFile } from "../lib/change-control/types";

const perms = JSON.stringify({
  version: 1,
  ceilings: {
    "slack.post": { channels: ["#general", "#sales"] },
    "brain.read": {},
    "propose-change": {},
    spend: { usdPerDay: 5 },
    runs: { maxPerDay: 10 },
  },
});

const agent = (over: Record<string, string> = {}) =>
  [
    "id: daily-brief",
    "name: Daily brief",
    "purpose: Summarize yesterday for the owner",
    "task: write.brand",
    `trigger: ${over.trigger ?? "{ type: schedule, cron: '0 8 * * 1-5', timezone: UTC }"}`,
    `brain: ${over.brain ?? "[business]"}`,
    "capabilities:",
    `  slack.post: { channels: [${over.channels ?? "'#general'"}] }`,
    "  brain.read: {}",
    `  spend: { usdPerDay: ${over.spend ?? "1"} }`,
    "  runs: { maxPerDay: 2 }",
    `enabled: ${over.enabled ?? "true"}`,
    "",
  ].join("\n");

const mod = (path: string, before: string, after: string): ChangedFile => ({ path, status: "modified", mode: "100644", previousMode: "100644", before, after });
const run = (files: ChangedFile[], tainted = false) => classifyChange({ files, tainted, basePermissions: perms });
const A = "agents/daily-brief.yaml";

describe("classifyChange (author's tests; adversarial suite is separate)", () => {
  it("auto: lowering spend", () => {
    expect(run([mod(A, agent(), agent({ spend: "0.5" }))]).lane).toBe("auto");
  });

  it("auto: disabling an agent", () => {
    expect(run([mod(A, agent(), agent({ enabled: "false" }))]).lane).toBe("auto");
  });

  it("auto: playbook edit", () => {
    const pb = (body: string) => `---\nid: daily-brief\ntitle: Daily brief\n---\n${body}`;
    expect(run([mod("playbooks/daily-brief.md", pb("Be brief."), pb("Be briefer."))]).lane).toBe("auto");
  });

  it("owner: adding a channel within ceilings", () => {
    const d = run([mod(A, agent(), agent({ channels: "'#general', '#sales'" }))]);
    expect(d.lane).toBe("owner");
    expect(d.reasons.join(" ")).toMatch(/#sales/);
  });

  it("owner: raising spend within ceilings", () => {
    expect(run([mod(A, agent(), agent({ spend: "3" }))]).lane).toBe("owner");
  });

  it("owner: new agent", () => {
    expect(run([{ path: A, status: "added", mode: "100644", before: null, after: agent() }]).lane).toBe("owner");
  });

  it("owner: tainted narrowing", () => {
    expect(run([mod(A, agent(), agent({ spend: "0.5" }))], true).lane).toBe("owner");
  });

  it("developer: exceeding ceilings", () => {
    expect(run([mod(A, agent(), agent({ channels: "'#general', '#random'" }))]).lane).toBe("developer");
  });

  it("developer: code file mixed in", () => {
    expect(run([mod(A, agent(), agent({ spend: "0.5" })), mod("lib/x.ts", "a", "b")]).lane).toBe("developer");
  });

  it("developer: symlink at an allowed path", () => {
    expect(run([{ ...mod(A, agent(), agent()), mode: "120000" }]).lane).toBe("developer");
  });

  it("owner: raising a permissions ceiling", () => {
    const raised = JSON.stringify({ version: 1, ceilings: { ...JSON.parse(perms).ceilings, spend: { usdPerDay: 50 } } });
    expect(run([mod("visaaa.permissions.json", perms, raised)]).lane).toBe("owner");
  });

  it("never returns empty reasons", () => {
    expect(run([mod(A, agent(), agent())]).reasons.length).toBeGreaterThan(0);
  });
});
