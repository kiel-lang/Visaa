import "server-only";
import type { AgentDeps } from "./agents/deps";
import { productionAgentDeps } from "./agents/deps-db";
import { dbInbox, handleApprovalAction, type ApprovalActionDeps } from "./approvals/actions";
import { configureChannels } from "./channels/deps";
import { SlackChannel } from "./channels/slack/channel";
import type { GetSecret } from "./channels/types";
import type { GatekeeperDeps } from "./change-control/gatekeeper";
import { loadGatekeeperDeps } from "./change-control/wiring";
import type { SlackChatDeps } from "./chat/slack";
import { ownerBySlack } from "./db/approvals";
import { dbEventDedupe } from "./db/inbound";
import { SetupIncompleteError, type SecretReader } from "./github/config";
import { inngest } from "./inngest-client";
import { OUTBOX_DISPATCH_EVENT, type DispatchDeps } from "./outbox/dispatch";
import { getSecret } from "./secrets";
import { deployedRepo } from "./setup/env";

/**
 * The single place production dependencies are assembled. Importing this
 * module registers the channel dependencies (Slack routes, web inbox) with
 * `configureChannels`. Nothing connects at import time: the database client,
 * Vault reads and GitHub tokens are all created on first use.
 */

const secrets: SecretReader = (name) => getSecret(name);

/** Channel secrets must exist; a missing one is a setup problem, named but never printed. */
const channelSecret: GetSecret = async (name) => {
  const v = await getSecret(name);
  if (!v) throw new SetupIncompleteError([name]);
  return v;
};

export const slackChannel = new SlackChannel({ getSecret: channelSecret });

function consoleUrl(): string | undefined {
  const prod = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  return prod && process.env.VERCEL_ENV === "production" ? `https://${prod}` : undefined;
}

/** Ask the dispatcher to run now (the cron sweep is the fallback). */
export async function notifyOutbox(): Promise<void> {
  await inngest.send({ name: OUTBOX_DISPATCH_EVENT, data: {} });
}

export const agentDeps = (): Promise<AgentDeps> => productionAgentDeps({ secrets, repo: deployedRepo(), notifyOutbox });

export const gatekeeperDeps = (): Promise<GatekeeperDeps> =>
  loadGatekeeperDeps({ secrets, repo: deployedRepo(), slack: slackChannel, consoleUrl: consoleUrl() });

export const outboxDeps = async (): Promise<DispatchDeps> => ({ slack: slackChannel });

export const approvalActionDeps: ApprovalActionDeps = {
  gatekeeper: gatekeeperDeps,
  slack: slackChannel,
  log: (m) => console.warn(m),
};

export const slackChatDeps = async (): Promise<SlackChatDeps> => ({
  resolveOwner: async (teamId, userId) => {
    const o = await ownerBySlack(teamId, userId);
    return o ? { id: o.id, githubLogin: o.githubLogin } : null;
  },
  notifyOutbox,
});

configureChannels({
  getSecret: channelSecret,
  dedupe: dbEventDedupe,
  inbox: dbInbox,
  onApprovalAction: async (tokenId, action, user) => {
    await handleApprovalAction(tokenId, action, { kind: "slack", teamId: user.teamId, userId: user.userId }, approvalActionDeps);
  },
});
