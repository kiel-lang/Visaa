import { cookies } from "next/headers";
import { connection, NextResponse } from "next/server";
import { requireOwner } from "@/lib/auth";
import { completeSetup, linkSlack } from "@/lib/db/owners";
import { getSecret, putSecret } from "@/lib/secrets";
import { baseUrl } from "@/lib/setup/env";
import { completeSlackInstall, SLACK_STATE_COOKIE, SlackSetupError } from "@/lib/setup/slack";

/** Slack sends the owner back here after they add the app. Owner only. */
export async function GET(req: Request): Promise<Response> {
  await connection(); // per request, never prerendered
  const auth = await requireOwner();
  if (!auth.ok) return Response.redirect(new URL("/login", req.url), 303);
  const url = new URL(req.url);
  const expectedState = (await cookies()).get(SLACK_STATE_COOKIE)?.value;
  let dest = "/setup?notice=slack";
  try {
    await completeSlackInstall(
      { code: url.searchParams.get("code"), state: url.searchParams.get("state"), expectedState, redirectUri: `${baseUrl(req)}/setup/slack/callback` },
      { getSecret, putSecret, linkOwner: (team, user) => linkSlack(auth.ownerId, team, user) },
    );
    await completeSetup("slack");
  } catch (e) {
    dest = e instanceof SlackSetupError && /expired/.test(e.message) ? "/setup/slack?error=state" : "/setup/slack?error=install";
  }
  const res = NextResponse.redirect(new URL(dest, req.url), 303);
  res.cookies.set(SLACK_STATE_COOKIE, "", { httpOnly: true, secure: true, sameSite: "lax", path: "/setup/slack", maxAge: 0 });
  return res;
}
