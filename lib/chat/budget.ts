import "server-only";
import { releaseSpend, settleSpend } from "../db";
import { reserveAgentSpend } from "../db/runtime";
import { loadAgents } from "../agents/load";

/**
 * The chat agent's daily spend cap, shared by Slack replies and the web
 * console chat: both reserve against the same "chat" agent id, so one cap
 * covers every way the owner can talk to VISAAA.
 */

export const CHAT_AGENT_ID = "chat";
/** Held per reply and settled to the real cost; also the charge when the gateway reports none. */
export const CHAT_RESERVE_USD = 0.05;
export const CHAT_DEFAULT_DAILY_USD = 2;
export const CHAT_MAX_OUTPUT_TOKENS = 1200;
export const CHAT_BUDGET_MESSAGE = "I've reached today's chat budget, so I'll pause replies until tomorrow (UTC). You can raise the limit in setup.";

export function defaultChatDailyUsd(): number {
  try {
    const usd = loadAgents().ceilings.spend?.usdPerDay;
    return typeof usd === "number" && usd > 0 ? usd : CHAT_DEFAULT_DAILY_USD;
  } catch {
    return CHAT_DEFAULT_DAILY_USD;
  }
}

/** Reserve before a model call, settle to the real cost after it. */
export type ChatBudget = {
  /** A hold, or null when today's cap is reached. */
  reserve(): Promise<{ id: string } | null>;
  /** Charge the real cost (a zero cost releases the hold). */
  settle(holdId: string, usd: number): Promise<void>;
};

export function dbChatBudget(opts: { usdPerDay?: () => number } = {}): ChatBudget {
  return {
    reserve: () =>
      reserveAgentSpend({
        agentId: CHAT_AGENT_ID,
        runRowId: null,
        usd: CHAT_RESERVE_USD,
        usdPerDay: (opts.usdPerDay ?? defaultChatDailyUsd)(),
        day: new Date().toISOString().slice(0, 10),
      }),
    settle: async (holdId, usd) => {
      if (usd > 0) await settleSpend(holdId, usd);
      else await releaseSpend(holdId);
    },
  };
}
