import "server-only";
import { createHash } from "node:crypto";
import { loadAgents } from "../agents/load";
import { productionAgentDeps } from "../agents/deps-db";
import { withRole } from "../db";
import { getSecret } from "../secrets";
import { deployedRepo } from "../setup/env";
import { FactKeySchema, FactValueSchema, SectionIdSchema, type Fact } from "./sections";
import type { InterviewDeps } from "./agent";

/**
 * Production InterviewDeps. Facts live in brain_facts (visaaa_runtime may
 * read and write it; the interview needs nothing from the control tables).
 * Owner chat is trusted, so the proposal PR is not tainted.
 */

export type DbInterviewDepsOptions = {
  /** Test seam: where the first agent's PR goes. Default: the agent GitHub App. */
  openPr?: InterviewDeps["openPr"];
  /** Test seam: the Slack channel agents may post to, if Slack is connected. */
  slackChannel?: () => Promise<string | null>;
};

/** Slack counts as connected when the bot token is stored and the install allows a channel to post in. */
async function connectedSlackChannel(): Promise<string | null> {
  try {
    if (!(await getSecret("slack.bot_token"))) return null;
  } catch {
    return null;
  }
  const channels = loadAgents().ceilings["slack.post"]?.channels;
  return channels?.[0] ?? null;
}

export function dbInterviewDeps(opts: DbInterviewDepsOptions = {}): InterviewDeps {
  return {
    facts: {
      async list(): Promise<Fact[]> {
        const rows = await withRole("visaaa_runtime", (tx) => tx`SELECT section, key, value FROM brain_facts ORDER BY section, key`);
        return rows.map((r) => ({ section: String(r.section), key: String(r.key), value: typeof r.value === "string" ? r.value : JSON.stringify(r.value) }));
      },
      async upsert(f) {
        const section = SectionIdSchema.parse(f.section);
        const key = FactKeySchema.parse(f.key);
        const value = FactValueSchema.parse(f.value);
        await withRole("visaaa_runtime", (tx) => tx`
          INSERT INTO brain_facts (section, key, value, source)
          VALUES (${section}, ${key}, ${tx.json(value)}, 'interview')
          ON CONFLICT (section, key) DO UPDATE SET value = EXCLUDED.value, source = 'interview'`);
      },
    },
    openPr:
      opts.openPr ??
      (async (req) => {
        const agents = await productionAgentDeps({ secrets: getSecret, repo: deployedRepo() });
        const agentId = /^agents\/([a-z0-9][a-z0-9_-]{0,63})\.yaml$/.exec(req.files[0]?.path ?? "")?.[1] ?? "interview";
        const digest = createHash("sha256").update(JSON.stringify(req.files)).digest("hex").slice(0, 16);
        return agents.openPr({
          agentId,
          runId: crypto.randomUUID(),
          // Same files, same proposal: asking twice does not open two PRs.
          dedupeKey: `interview:${agentId}:${digest}`,
          title: req.title,
          summary: req.summary,
          files: req.files,
          tainted: false,
          taintReasons: [],
        });
      }),
    async delivery() {
      const channel = await (opts.slackChannel ?? connectedSlackChannel)();
      return channel ? { kind: "slack", channel } : { kind: "console" };
    },
    // No installation timezone is stored yet.
    timezone: async () => "UTC",
  };
}
