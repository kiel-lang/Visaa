import { randomBytes } from "node:crypto";
import { connection, NextResponse } from "next/server";
import { authorizeUrl, LOGIN_STATE_COOKIE } from "@/lib/auth";
import { getSecret } from "@/lib/secrets";
import { baseUrl } from "@/lib/setup/env";

/** Sign in with GitHub (the gatekeeper app's OAuth web flow). Owners only. */
export async function GET(req: Request): Promise<Response> {
  await connection(); // per request, never prerendered
  const clientId = await getSecret("github.gatekeeper.client_id");
  if (!clientId) {
    return new Response("Sign-in isn't set up yet. Open /setup to finish setting up VISAAA.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const state = randomBytes(24).toString("base64url");
  const res = NextResponse.redirect(authorizeUrl(clientId, `${baseUrl(req)}/login/callback`, state), 303);
  res.headers.set("cache-control", "no-store");
  res.cookies.set(LOGIN_STATE_COOKIE, state, { httpOnly: true, secure: true, sameSite: "lax", path: "/login", maxAge: 600 });
  return res;
}
