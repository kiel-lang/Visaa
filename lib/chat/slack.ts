import "server-only";
import { generateText } from "ai";
import type { Inngest } from "inngest";
import { z } from "zod";
import { SLACK_EVENT_NAME } from "../channels/slack/handlers";
import { normalizeSlackMessage } from "../channels/slack/inbound";
import type { OwnerRef } from "../channels/types";
import { claimRun, releaseSpend, settleSpend } from "../db";
import { enqueueSlack, recordRunRow, reserveAgentSpend, runByDedupeKey } from "../db/runtime";
import { stepCostUsd } from "../agents/run";
import { classifyChat, resolveModel, routingTable } from "../models";
import { CHAT_AGENT_ID, CHAT_BUDGET_MESSAGE, CHAT_DEFAULT_DAILY_USD, CHAT_MAX_OUTPUT_TOKENS, CHAT_RESERVE_USD, defaultChatDailyUsd } from "./budget";

/**
 * Slack inbound: an owner's DM or @mention gets a chat-agent reply, posted
 * in the same thread through the outbox.
 *
 * Non-owners (DECISION): ignored. No reply, no model call, no side effect,
 * so a stranger in a shared channel can neither spend the owner's budget nor
 * use the bot to post. The event is acknowledged and dropped.
 */

export { CHAT_AGENT_ID, CHAT_DEFAULT_DAILY_USD, CHAT_RESERVE_USD };
const REPLY_MAX = 3900;

export const SlackEventDataSchema = z.object({
  eventId: z.string().min(1).max(200),
  teamId: z.string().min(1).max(64).nullable(),
  event: z.looseObject({ type: z.string(), channel_type: z.string().optional() }),
});

export type SlackChatDeps = {
  resolveOwner: (teamId: string | undefined, slackUserId: string) => Promise<OwnerRef | null>;
  /** One model call. Default: AI SDK generateText through the gateway. */
  generate?: (args: { model: string; providerOptions: Record<string, Record<string, unknown>>; instructions: string; prompt: string; maxOutputTokens: number }) => Promise<{ text: string; usd?: number | null }>;
  /** Daily USD cap for chat replies. Default: the spend ceiling in visaaa.permissions.json, else CHAT_DEFAULT_DAILY_USD. */
  chatDailyUsd?: () => number;
  classify?: typeof classifyChat;
  notifyOutbox?: () => Promise<void>;
};

export type SlackChatResult =
  | { handled: "replied"; runId: string }
  | { handled: "ignored"; why: "not-a-dm-or-mention" | "not-a-user-message" | "non-owner" | "empty" | "duplicate" | "invalid" };

const defaultGenerate: NonNullable<SlackChatDeps["generate"]> = async (a) => {
  const r = await generateText({ model: a.model, providerOptions: a.providerOptions as never, instructions: a.instructions, prompt: a.prompt, maxOutputTokens: a.maxOutputTokens });
  return { text: r.text, usd: stepCostUsd(r) };
};

/** Drop `<@U123>` mentions so the model sees the question, not the bot's id. */
export function stripMentions(text: string): string {
  return text.replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, "").trim();
}

export async function handleSlackEvent(raw: unknown, deps: SlackChatDeps): Promise<SlackChatResult> {
  const data = SlackEventDataSchema.safeParse(raw);
  if (!data.success) return { handled: "ignored", why: "invalid" };
  const { eventId, teamId, event } = data.data;
  const isMention = event.type === "app_mention";
  const isDm = event.type === "message" && event.channel_type === "im";
  if (!isMention && !isDm) return { handled: "ignored", why: "not-a-dm-or-mention" };

  const msg = await normalizeSlackMessage(event, { teamId: teamId ?? undefined, resolveOwner: deps.resolveOwner });
  if (!msg) return { handled: "ignored", why: "not-a-user-message" };
  if (!msg.trusted) return { handled: "ignored", why: "non-owner" };
  const question = stripMentions(msg.text);
  if (!question) return { handled: "ignored", why: "empty" };

  const key = `${CHAT_AGENT_ID}:slack:${eventId}`;
  const claimed = await claimRun(key, { agentId: CHAT_AGENT_ID, triggerKind: "chat", triggerRef: `slack:${eventId}` });
  // A retry of an attempt that never finished picks the same run up again; a finished one is a duplicate.
  const prior = claimed ? null : await runByDedupeKey(key);
  const run = claimed ?? (prior && prior.status === "queued" ? { id: prior.id, dedupeKey: key } : null);
  if (!run) return { handled: "ignored", why: "duplicate" };
  const startedAt = new Date().toISOString();

  const sep = msg.threadRef.indexOf(":");
  const channel = msg.threadRef.slice(0, sep);
  const threadTs = msg.threadRef.slice(sep + 1);

  let text: string;
  let status: "succeeded" | "failed" = "succeeded";
  let model: string | null = null;
  let error: string | undefined;
  let costUsd = 0;
  // Chat replies spend the owner's money too: cap them per day like any agent.
  const hold = await reserveAgentSpend({ agentId: CHAT_AGENT_ID, runRowId: run.id, usd: CHAT_RESERVE_USD, usdPerDay: (deps.chatDailyUsd ?? defaultChatDailyUsd)(), day: new Date().toISOString().slice(0, 10) });
  try {
    if (!hold) throw new ChatBudgetReached();
    const table = routingTable();
    const route = await (deps.classify ?? classifyChat)({ table, message: question });
    const resolved = resolveModel({ table, task: route.task, difficulty: route.difficulty });
    model = resolved.model;
    const out = await (deps.generate ?? defaultGenerate)({
      model: resolved.model,
      providerOptions: { ...resolved.providerOptions },
      instructions: "You are the owner's VISAAA assistant, replying in Slack. Be concise and say when you are unsure.",
      prompt: question,
      maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
    });
    costUsd = out.usd ?? CHAT_RESERVE_USD;
    await settleSpend(hold.id, costUsd);
    text = out.text.trim() || "I don't have an answer for that.";
  } catch (e) {
    status = "failed";
    if (e instanceof ChatBudgetReached) {
      error = "chat daily budget reached";
      text = CHAT_BUDGET_MESSAGE;
    } else {
      // The model may have run before failing; charge the hold rather than release it.
      if (hold) await settleSpend(hold.id, CHAT_RESERVE_USD).catch(() => releaseSpend(hold.id).catch(() => {}));
      costUsd = hold ? CHAT_RESERVE_USD : 0;
      error = e instanceof Error ? e.message : "model call failed";
      text = "Sorry, I couldn't answer that just now. Please try again in a minute.";
    }
  }

  await enqueueSlack({
    dedupeKey: `slack:reply:${eventId}`,
    agentId: CHAT_AGENT_ID,
    runRowId: run.id,
    kind: "slack.reply",
    payload: { channel, text: text.length > REPLY_MAX ? `${text.slice(0, REPLY_MAX)}…` : text, ...(/^\d+\.\d+$/.test(threadTs) ? { threadTs } : {}) },
  });
  await recordRunRow({
    runId: run.id,
    agentId: CHAT_AGENT_ID,
    dedupeKey: run.dedupeKey,
    status,
    tainted: false,
    costUsd,
    model,
    startedAt,
    finishedAt: new Date().toISOString(),
    error,
  });
  await deps.notifyOutbox?.().catch(() => {});
  return { handled: "replied", runId: run.id };
}

export function createSlackEventFunction(client: Inngest, deps: () => Promise<SlackChatDeps>) {
  return client.createFunction(
    { id: "slack-event-received", name: "Slack: inbound message", triggers: [{ event: SLACK_EVENT_NAME }], retries: 2 },
    async ({ event, step }) => step.run("handle", async () => handleSlackEvent(event.data, await deps())),
  );
}

class ChatBudgetReached extends Error {}
