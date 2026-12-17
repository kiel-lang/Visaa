import { stringify } from "yaml";
import { parseOwnerConfig } from "../config/parse";
import type { AgentConfig, Capabilities } from "../config/schemas";
import type { Fact } from "./sections";

/**
 * Starter agents the interviewer can offer. Each renders to an agent YAML and
 * a playbook that are validated with the same parser the gatekeeper uses, so
 * the first proposal can't fail review for formatting reasons.
 */

export type DeliveryChannel = { kind: "slack"; channel: string } | { kind: "console" };

/** The capability that delivers to the owner's chosen channel. */
function deliveryCapabilities(d: DeliveryChannel): Capabilities {
  return d.kind === "slack" ? { "slack.post": { channels: [d.channel] } } : { "console.post": {} };
}

export type TemplateId = "daily-brief" | "weekly-metrics-digest";

export type TemplateParams = {
  delivery: DeliveryChannel;
  timezone: string;
  /** Hour of day, 0–23, local to timezone. */
  hour: number;
};

export type RenderedAgent = { id: TemplateId; agentPath: string; agentYaml: string; playbookPath: string; playbookMd: string; config: AgentConfig };

type Template = {
  id: TemplateId;
  name: string;
  pitch: string;
  build: (p: TemplateParams) => { agent: Omit<AgentConfig, "id" | "enabled">; playbook: string };
};

const budget = (usdPerDay: number, maxPerDay: number): Capabilities => ({ spend: { usdPerDay }, runs: { maxPerDay } });

const TEMPLATES: Record<TemplateId, Template> = {
  "daily-brief": {
    id: "daily-brief",
    name: "Daily brief",
    pitch: "Every weekday morning, a short note on what matters today, based on your goals.",
    build: (p) => ({
      agent: {
        name: "Daily brief",
        purpose: "Every weekday morning, post a short brief of what matters today, based on the business notes.",
        task: "write.brand",
        trigger: { type: "schedule", cron: `0 ${p.hour} * * 1-5`, timezone: p.timezone },
        playbook: "daily-brief",
        brain: ["overview", "priorities", "voice"],
        capabilities: { ...deliveryCapabilities(p.delivery), "brain.read": {}, ...budget(1, 2) },
      },
      playbook: [
        "Write a brief for the owner to read in under a minute.",
        "",
        "1. Start with the single most important thing for today, tied to a goal in priorities.",
        "2. Add at most three short bullets: what to do, what to watch, what can wait.",
        "3. Use the voice notes. No filler, no greetings longer than three words.",
        "4. If you don't know something, say so in one line instead of guessing.",
      ].join("\n"),
    }),
  },
  "weekly-metrics-digest": {
    id: "weekly-metrics-digest",
    name: "Weekly numbers",
    pitch: "Every Monday, the numbers you said you watch, with what changed and one suggestion.",
    build: (p) => ({
      agent: {
        name: "Weekly numbers",
        purpose: "Every Monday, summarize the numbers the owner watches and suggest one action.",
        task: "write.brand",
        trigger: { type: "schedule", cron: `0 ${p.hour} * * 1`, timezone: p.timezone },
        playbook: "weekly-metrics-digest",
        brain: ["overview", "priorities"],
        capabilities: { ...deliveryCapabilities(p.delivery), "brain.read": {}, ...budget(1, 1) },
      },
      playbook: [
        "Write the owner's Monday numbers note.",
        "",
        "1. List each number from priorities that you have a value for, with last week's change.",
        "2. Never invent a number. If a value is missing, write \"not connected yet\" for it.",
        "3. End with one concrete suggestion for this week, linked to a goal.",
      ].join("\n"),
    }),
  },
};

export function listTemplates() {
  return Object.values(TEMPLATES).map(({ id, name, pitch }) => ({ id, name, pitch }));
}

/**
 * Suggest starter agents from what the owner said. Deterministic keyword
 * heuristics only: the interviewer explains, the owner chooses.
 */
export function recommend(facts: Fact[]): TemplateId[] {
  const text = facts.map((f) => f.value.toLowerCase()).join(" ");
  const numbers = /\b(revenue|sales|orders|conversion|traffic|signups?|churn|margin|numbers?|metrics?|kpis?)\b/.test(text);
  return numbers ? ["weekly-metrics-digest", "daily-brief"] : ["daily-brief", "weekly-metrics-digest"];
}

export function renderAgent(id: TemplateId, params: TemplateParams): RenderedAgent {
  if (!Number.isInteger(params.hour) || params.hour < 0 || params.hour > 23) throw new Error("hour must be 0–23");
  const t = TEMPLATES[id];
  const { agent, playbook } = t.build(params);
  const config = { id, enabled: true, ...agent } as AgentConfig;

  const agentYaml = `# Created by the setup interview. Edit by asking your agent, or open a pull request.\n${stringify(config, { lineWidth: 0 })}`;
  const playbookMd = `---\n${stringify({ id, title: t.name }).trimEnd()}\n---\n${playbook}\n`;
  const agentPath = `agents/${id}.yaml`;
  const playbookPath = `playbooks/${id}.md`;

  // Fail here rather than at review time.
  const a = parseOwnerConfig("agent", agentYaml, agentPath);
  if (!a.ok) throw new Error(a.error);
  const pb = parseOwnerConfig("playbook", playbookMd, playbookPath);
  if (!pb.ok) throw new Error(pb.error);
  return { id, agentPath, agentYaml, playbookPath, playbookMd, config: a.value as AgentConfig };
}
