import "@/lib/bootstrap";
import { channelDeps, notConfigured } from "@/lib/channels/deps";
import { createInteractivityHandler } from "@/lib/channels/slack/handlers";

export async function POST(request: Request): Promise<Response> {
  const { getSecret, onApprovalAction } = channelDeps();
  if (!getSecret || !onApprovalAction) return notConfigured();
  return createInteractivityHandler({ getSecret, onApprovalAction })(request);
}
