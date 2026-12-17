import { requireOwner } from "@/lib/auth";
import { dbChatBudget } from "@/lib/chat/budget";
import { createChatHandler } from "@/lib/chat/handler";
import { dbChatStore } from "@/lib/chat/store";
import { dbInterviewDeps } from "@/lib/interview/deps-db";
import { loadAgents } from "@/lib/agents/load";
import { interviewProposalExists } from "@/lib/db/proposals";

async function firstAgentProposed(): Promise<boolean> {
  if (loadAgents().agents.length > 0) return true;
  return interviewProposalExists();
}

export const maxDuration = 60;

export async function POST(request: Request): Promise<Response> {
  return createChatHandler({ requireOwner, store: dbChatStore, interview: dbInterviewDeps(), budget: dbChatBudget(), firstAgentProposed })(request);
}
