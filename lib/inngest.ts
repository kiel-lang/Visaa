import { createAgentFunctions } from "./agents/inngest";
import { loadAgents } from "./agents/load";
import { agentDeps, gatekeeperDeps, outboxDeps, slackChatDeps } from "./bootstrap";
import { createGatekeeperFunction } from "./change-control/wiring";
import { createSlackEventFunction } from "./chat/slack";
import { inngest } from "./inngest-client";
import { createOutboxFunction } from "./outbox/dispatch";
import { createReleaseFunction } from "./release/inngest";
import { createTelemetryFunction } from "./telemetry/send";

export { inngest };

/** Spike: proves the Inngest app syncs and can run a function end to end. */
export const ping = inngest.createFunction(
  { id: "spike-ping", triggers: [{ event: "visaaa/spike.ping" }] },
  async ({ event, step }) => {
    const at = await step.run("record", () => new Date().toISOString());
    return { ok: true, receivedAt: at, sentAt: event.data?.sentAt ?? null };
  },
);

/**
 * Agents from agents/*.yaml, loaded from the deployed filesystem. Each run
 * builds production deps (lib/agents/deps-db.ts), which refuse to start,
 * naming what is missing, until setup is complete.
 */
export const agentFunctions = createAgentFunctions(inngest, { load: () => loadAgents(), deps: agentDeps });

/** Sends pending outbox rows (Slack posts), with backoff, holding paused agents' items. */
export const outboxFunction = createOutboxFunction(inngest, outboxDeps);

/** Evaluates a pull request on `visaaa/github.pr.changed` (from the GitHub webhook). */
export const gatekeeperFunction = createGatekeeperFunction(inngest, gatekeeperDeps);

/** Owner DMs and mentions in Slack get a chat reply in thread. */
export const slackEventFunction = createSlackEventFunction(inngest, slackChatDeps);

/** Opt-in daily telemetry. Does nothing at all while telemetry is off (the default). */
export const telemetryDaily = createTelemetryFunction(inngest);

/** Migration release step (production only; see lib/release/migrate.ts). */
export const releaseMigrateFunction = createReleaseFunction(inngest);

export const functions = [
  ping,
  ...agentFunctions,
  telemetryDaily,
  releaseMigrateFunction,
  outboxFunction,
  gatekeeperFunction,
  slackEventFunction,
];
