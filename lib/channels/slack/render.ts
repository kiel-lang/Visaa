import type { ApprovalAction, ApprovalCard } from "../types";
import { escapeMrkdwn, truncate } from "./escape";

export const APPROVAL_ACTION_PREFIX = "visaaa.approval.";

export const AGENT_NOTE_LABEL = "Agent's note (unverified)";

export type SlackBlock = Record<string, unknown>;

const BUTTONS: Record<ApprovalAction, { text: string; style?: "primary" | "danger" }> = {
  allow: { text: "Allow", style: "primary" },
  reject: { text: "Reject", style: "danger" },
  later: { text: "Ask me later" },
};

/** Quote every line so the note reads as a quotation, not as our own text. */
function quote(text: string): string {
  return text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

/**
 * Pure, deterministic Block Kit for an approval card. Same card in, same
 * blocks out. Every string that can contain untrusted text is escaped. The
 * button `value` is the opaque token id only; parameters never leave the DB.
 */
export function renderApprovalCard(card: ApprovalCard): SlackBlock[] {
  const blocks: SlackBlock[] = [
    { type: "header", text: { type: "plain_text", text: truncate(card.title, 150), emoji: false } },
    { type: "context", elements: [{ type: "mrkdwn", text: `Lane: *${escapeMrkdwn(card.lane)}*` }] },
  ];

  if (card.facts.length > 0) {
    const lines = card.facts.map((f) => {
      const after = escapeMrkdwn(truncate(f.after, 300));
      const value = f.before === undefined ? after : `${escapeMrkdwn(truncate(f.before, 300))} → ${after}`;
      return `*${escapeMrkdwn(truncate(f.label, 100))}*\n${value}`;
    });
    blocks.push({ type: "section", text: { type: "mrkdwn", text: truncate(lines.join("\n\n"), 2900) } });
  }

  if (card.irreversible.length > 0) {
    const items = card.irreversible.map((i) => `• ${escapeMrkdwn(truncate(i, 300))}`).join("\n");
    blocks.push({ type: "section", text: { type: "mrkdwn", text: truncate(`*Can't be undone*\n${items}`, 2900) } });
  }

  if (card.agentNote !== undefined && card.agentNote.trim() !== "") {
    blocks.push({ type: "divider" });
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `*${AGENT_NOTE_LABEL}*` }] });
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: truncate(quote(escapeMrkdwn(truncate(card.agentNote, 1500))), 2900) },
    });
  }

  blocks.push({
    type: "actions",
    block_id: "visaaa_approval",
    elements: card.actions.map((a) => ({
      type: "button",
      action_id: `${APPROVAL_ACTION_PREFIX}${a}`,
      text: { type: "plain_text", text: BUTTONS[a].text, emoji: false },
      value: card.tokenId,
      ...(BUTTONS[a].style ? { style: BUTTONS[a].style } : {}),
    })),
  });

  return blocks;
}

/** Plain text fallback for notifications. Title only: no model text. */
export function approvalFallbackText(card: ApprovalCard): string {
  return `Approval needed: ${escapeMrkdwn(card.title)}`;
}
