import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Inngest } from "inngest";
import { describe, expect, it } from "vitest";
import { createAgentFunctions } from "../lib/agents/inngest";
import { loadAgents, nodeFs, type ConfigFs } from "../lib/agents/load";
import { parseOwnerConfig } from "../lib/config/parse";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function memFs(files: Record<string, string>): ConfigFs {
  return {
    list: (dir) => Object.keys(files).filter((p) => p.startsWith(dir + "/")).map((p) => p.slice(dir.length + 1)),
    read: (p) => files[p] ?? null,
  };
}

const permissions = JSON.stringify({
  version: 1,
  ceilings: {
    "slack.post": { channels: ["#general"] },
    "brain.read": {},
    spend: { usdPerDay: 5 },
    runs: { maxPerDay: 10 },
  },
});

const agentYaml = (id: string, extra = "") => `id: ${id}
name: ${id}
purpose: Example
task: agent.tools
trigger:
  type: schedule
  cron: "0 8 * * *"
capabilities:
  slack.post:
    channels: ["#general"]
  spend:
    usdPerDay: 1
  runs:
    maxPerDay: 2
${extra}`;

describe("loadAgents", () => {
  it("a fresh install ships no agents and loads cleanly", () => {
    const r = loadAgents(nodeFs(repoRoot));
    expect(r.errors).toEqual([]);
    expect(r.agents).toEqual([]);
  });

  it("the documented example agent and playbook still validate", () => {
    const yaml = readFileSync(join(repoRoot, "docs/examples/agents/daily-brief.yaml"), "utf8");
    const md = readFileSync(join(repoRoot, "docs/examples/playbooks/daily-brief.md"), "utf8");
    const a = parseOwnerConfig("agent", yaml, "agents/daily-brief.yaml");
    expect(a.ok).toBe(true);
    expect(parseOwnerConfig("playbook", md, "playbooks/daily-brief.md").ok).toBe(true);
  });

  it("loads a valid agent", () => {
    const r = loadAgents(memFs({ "visaaa.permissions.json": permissions, "agents/ok.yaml": agentYaml("ok") }));
    expect(r.errors).toEqual([]);
    expect(r.agents.map((a) => a.config.id)).toEqual(["ok"]);
  });

  it("excludes an agent over a ceiling and reports why, keeping the others", () => {
    const over = agentYaml("greedy").replace("usdPerDay: 1", "usdPerDay: 50").replace('["#general"]', '["#general", "#random"]');
    const r = loadAgents(memFs({ "visaaa.permissions.json": permissions, "agents/ok.yaml": agentYaml("ok"), "agents/greedy.yaml": over }));
    expect(r.agents.map((a) => a.config.id)).toEqual(["ok"]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/agents\/greedy\.yaml/);
    expect(r.errors[0]).toMatch(/#random/);
    expect(r.errors[0]).toMatch(/spend/);
  });

  it("excludes an agent holding a capability the ceilings do not list", () => {
    const r = loadAgents(memFs({ "visaaa.permissions.json": permissions, "agents/web.yaml": agentYaml("web", "  web.fetch:\n    domains: [example.com]\n") }));
    expect(r.agents).toEqual([]);
    expect(r.errors[0]).toMatch(/web\.fetch/);
  });

  it("excludes an invalid agent whole, never partially", () => {
    const r = loadAgents(memFs({ "visaaa.permissions.json": permissions, "agents/bad.yaml": agentYaml("bad", "  shell: {}\n") }));
    expect(r.agents).toEqual([]);
    expect(r.errors[0]).toMatch(/agents\/bad\.yaml/);
  });

  it("excludes an agent whose id does not match its file", () => {
    const r = loadAgents(memFs({ "visaaa.permissions.json": permissions, "agents/one.yaml": agentYaml("two") }));
    expect(r.agents).toEqual([]);
    expect(r.errors[0]).toMatch(/must match/);
  });

  it("excludes an agent whose playbook is missing or invalid", () => {
    const r = loadAgents(
      memFs({
        "visaaa.permissions.json": permissions,
        "agents/a.yaml": agentYaml("a", "playbook: nope\n"),
        "agents/b.yaml": agentYaml("b", "playbook: broken\n"),
        "playbooks/broken.md": "no front matter",
      }),
    );
    expect(r.agents).toEqual([]);
    expect(r.errors.join("\n")).toMatch(/playbook "nope" not found/);
    expect(r.errors.join("\n")).toMatch(/playbook "broken" is invalid/);
  });

  it("ignores files with non-config names", () => {
    const r = loadAgents(memFs({ "visaaa.permissions.json": permissions, "agents/Evil.yml": agentYaml("evil") }));
    expect(r.agents).toEqual([]);
    expect(r.errors[0]).toMatch(/not a valid agent file name/);
  });

  it("with no permissions file, excludes every agent that holds a capability", () => {
    const r = loadAgents(memFs({ "agents/ok.yaml": agentYaml("ok") }));
    expect(r.agents).toEqual([]);
    expect(r.errors.join("\n")).toMatch(/visaaa\.permissions\.json: missing/);
  });

  it("refuses symlinked config files", () => {
    const dir = mkdtempSync(join(tmpdir(), "visaaa-load-"));
    mkdirSync(join(dir, "agents"));
    writeFileSync(join(dir, "visaaa.permissions.json"), permissions);
    writeFileSync(join(dir, "real.yaml"), agentYaml("linked"));
    symlinkSync(join(dir, "real.yaml"), join(dir, "agents", "linked.yaml"));
    const r = loadAgents(nodeFs(dir));
    expect(r.agents).toEqual([]);
    expect(r.errors[0]).toMatch(/not a regular file/);
  });
});

describe("createAgentFunctions", () => {
  it("registers a cron function per scheduled agent plus one event function", () => {
    const client = new Inngest({ id: "visaaa-test" });
    const fns = createAgentFunctions(client, {
      load: () => loadAgents(memFs({ "visaaa.permissions.json": permissions, "agents/ok.yaml": agentYaml("ok") })),
      deps: () => {
        throw new Error("not used");
      },
    });
    const ids = fns.map((f) => f.id());
    expect(ids).toEqual(["agent-ok-schedule", "agent-events"]);
    const cfg = fns[0]["getConfig"]({ baseUrl: new URL("https://app.test/api/inngest"), appPrefix: "visaaa-test" })[0];
    expect(cfg.triggers).toEqual([{ cron: "TZ=UTC 0 8 * * *" }]);
  });
});
