import { z } from "zod";
import type { GetSecret } from "../types";

const SlackResponse = z.looseObject({
  ok: z.boolean(),
  error: z.string().optional(),
  ts: z.string().optional(),
  channel: z.string().optional(),
});

export type SlackFetch = typeof fetch;

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
  ) {
    super(`Slack ${method} failed: ${code}`);
    this.name = "SlackApiError";
  }
}

/**
 * Call one Slack Web API method. The bot token is read through the injected
 * `getSecret()` on every call (no caching here), and the response is parsed
 * with zod. `fetchImpl` is injectable so tests never touch the network.
 */
export async function slackApi(
  method: "chat.postMessage" | "chat.update",
  body: Record<string, unknown>,
  deps: { getSecret: GetSecret; fetch?: SlackFetch },
): Promise<{ ts: string; channel: string }> {
  const token = await deps.getSecret("slack.bot_token");
  const res = await (deps.fetch ?? fetch)(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new SlackApiError(method, `http_${res.status}`);
  const parsed = SlackResponse.parse(await res.json());
  if (!parsed.ok) throw new SlackApiError(method, parsed.error ?? "unknown_error");
  if (!parsed.ts || !parsed.channel) throw new SlackApiError(method, "missing_ts");
  return { ts: parsed.ts, channel: parsed.channel };
}
