import { randomBytes } from "node:crypto";
import { connection, NextResponse } from "next/server";
import { getSecret } from "@/lib/secrets";
import { baseUrl } from "@/lib/setup/env";
import { gateRoute } from "@/lib/setup/gate";
import { SLACK_STATE_COOKIE, slackAuthorizeUrl } from "@/lib/setup/slack";

/** Start the Slack OAuth v2 install. Owner only. */
export async function GET(req: Request): Promise<Response> {
  await connection(); // per request, never prerendered
  const denied = await gateRoute(req, "owner");
  if (denied) return denied;
  const clientId = await getSecret("slack.client_id");
  if (!clientId) return Response.redirect(new URL("/setup/slack", req.url), 303);
  const state = randomBytes(24).toString("base64url");
  const res = NextResponse.redirect(slackAuthorizeUrl(clientId, `${baseUrl(req)}/setup/slack/callback`, state), 303);
  res.cookies.set(SLACK_STATE_COOKIE, state, { httpOnly: true, secure: true, sameSite: "lax", path: "/setup/slack", maxAge: 600 });
  return res;
}
