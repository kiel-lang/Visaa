import "@/lib/bootstrap";
import { channelDeps, notConfigured } from "@/lib/channels/deps";
import { createEventsHandler } from "@/lib/channels/slack/handlers";
import { inngest } from "@/lib/inngest";

export async function POST(request: Request): Promise<Response> {
  const { getSecret, dedupe } = channelDeps();
  if (!getSecret || !dedupe) return notConfigured();
  return createEventsHandler({ getSecret, dedupe, send: (payload) => inngest.send(payload) })(request);
}
