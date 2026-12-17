import { z } from "zod";
import { stateMatches } from "../auth";

/**
 * Slack setup: an app manifest the owner creates with one click, then the
 * OAuth v2 install. The installing Slack user is linked to the signed-in
 * owner so their Slack button presses count as owner approvals.
 */

export const SLACK_BOT_SCOPES = ["chat:write", "im:history", "app_mentions:read", "users:read"] as const;
export const SLACK_STATE_COOKIE = "visaaa_slack_state";

export function buildSlackManifest(baseUrl: string) {
  return {
    display_information: {
      name: "VISAAA",
      description: "Your VISAAA assistants: messages, updates and approvals.",
    },
    features: {
      bot_user: { display_name: "VISAAA", always_online: true },
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    },
    oauth_config: {
      redirect_urls: [`${baseUrl}/setup/slack/callback`],
      scopes: { bot: [...SLACK_BOT_SCOPES] },
    },
    settings: {
      event_subscriptions: {
        request_url: `${baseUrl}/api/slack/events`,
        bot_events: ["app_mention", "message.im"],
      },
      interactivity: { is_enabled: true, request_url: `${baseUrl}/api/slack/interactivity` },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}

/** Link that opens Slack's "create app from manifest" page pre-filled. */
export function slackCreateAppUrl(baseUrl: string): string {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(buildSlackManifest(baseUrl)))}`;
}

export function slackAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const u = new URL("https://slack.com/oauth/v2/authorize");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("scope", SLACK_BOT_SCOPES.join(","));
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("state", state);
  return u.toString();
}

/** Loose shape checks for what the owner pastes; Slack itself is the real test. */
export const SlackCredentialsSchema = z.object({
  signingSecret: z.string().trim().regex(/^[a-f0-9]{32}$/i, "The signing secret is 32 letters and numbers, from Basic Information."),
  clientId: z.string().trim().regex(/^\d+\.\d+$/, "The client ID looks like two numbers with a dot, from Basic Information."),
  clientSecret: z.string().trim().regex(/^[a-f0-9]{32}$/i, "The client secret is 32 letters and numbers, from Basic Information."),
});

const OAuthAccessSchema = z.object({
  ok: z.literal(true),
  access_token: z.string().regex(/^xoxb-/),
  token_type: z.literal("bot"),
  bot_user_id: z.string().optional(),
  team: z.object({ id: z.string().regex(/^[A-Z0-9]{2,32}$/) }),
  authed_user: z.object({ id: z.string().regex(/^[A-Z0-9]{2,32}$/) }),
});

export class SlackSetupError extends Error {}

export type SlackInstallDeps = {
  fetch?: typeof fetch;
  getSecret: (name: string) => Promise<string | null>;
  putSecret: (name: string, value: string) => Promise<void>;
  linkOwner: (teamId: string, userId: string) => Promise<void>;
};

/** Finish the OAuth v2 install: check state, exchange the code, store the bot token, link the owner. */
export async function completeSlackInstall(
  args: { code: string | null; state: string | null; expectedState: string | undefined; redirectUri: string },
  deps: SlackInstallDeps,
): Promise<{ teamId: string; userId: string }> {
  if (!stateMatches(args.expectedState, args.state)) throw new SlackSetupError("This Slack link has expired or was opened in another browser. Start again from the setup page.");
  if (!args.code || !/^[A-Za-z0-9._-]{1,200}$/.test(args.code)) throw new SlackSetupError("Slack didn't send an install code. Try again.");
  const [clientId, clientSecret] = await Promise.all([deps.getSecret("slack.client_id"), deps.getSecret("slack.client_secret")]);
  if (!clientId || !clientSecret) throw new SlackSetupError("Paste your Slack app's details first.");

  const res = await (deps.fetch ?? fetch)("https://slack.com/api/oauth.v2.access", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code: args.code, redirect_uri: args.redirectUri }),
  });
  const body = OAuthAccessSchema.safeParse(await res.json().catch(() => null));
  if (!res.ok || !body.success) throw new SlackSetupError("Slack didn't finish the install. Check the client ID and secret, then try again.");

  await deps.putSecret("slack.bot_token", body.data.access_token);
  await deps.putSecret("slack.team_id", body.data.team.id);
  await deps.linkOwner(body.data.team.id, body.data.authed_user.id);
  return { teamId: body.data.team.id, userId: body.data.authed_user.id };
}
