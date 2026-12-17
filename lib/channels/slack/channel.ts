import type { ApprovalCard, ApprovalState, Channel, GetSecret, OutboundMessage, Recipient, SentRef } from "../types";
import { slackApi, type SlackFetch } from "./client";
import { escapeMrkdwn } from "./escape";
import { approvalFallbackText, renderApprovalCard } from "./render";

export type SlackChannelDeps = { getSecret: GetSecret; fetch?: SlackFetch };

const STATE_TEXT: Record<ApprovalState, string> = {
  approved: "Approved.",
  rejected: "Rejected.",
  expired: "This approval expired.",
};

function slackTarget(to: Recipient): { channelId: string; threadTs?: string } {
  if (to.channel !== "slack") throw new Error("SlackChannel can only send to a slack recipient");
  return { channelId: to.channelId, threadTs: to.threadTs };
}

export class SlackChannel implements Channel {
  readonly id = "slack" as const;
  constructor(private readonly deps: SlackChannelDeps) {}

  async send(to: Recipient, message: OutboundMessage): Promise<SentRef> {
    const { channelId, threadTs } = slackTarget(to);
    const r = await slackApi(
      "chat.postMessage",
      { channel: channelId, text: escapeMrkdwn(message.text), ...(threadTs ? { thread_ts: threadTs } : {}), link_names: false, unfurl_links: false },
      this.deps,
    );
    return { channel: "slack", conversation: r.channel, id: r.ts };
  }

  async requestApproval(to: Recipient, card: ApprovalCard): Promise<SentRef> {
    const { channelId, threadTs } = slackTarget(to);
    const r = await slackApi(
      "chat.postMessage",
      {
        channel: channelId,
        text: approvalFallbackText(card),
        blocks: renderApprovalCard(card),
        ...(threadTs ? { thread_ts: threadTs } : {}),
        link_names: false,
        unfurl_links: false,
      },
      this.deps,
    );
    return { channel: "slack", conversation: r.channel, id: r.ts };
  }

  /** Replace the card with its outcome, which removes the buttons. */
  async updateApproval(ref: SentRef, state: ApprovalState): Promise<void> {
    const text = STATE_TEXT[state];
    await slackApi(
      "chat.update",
      { channel: ref.conversation, ts: ref.id, text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] },
      this.deps,
    );
  }
}
