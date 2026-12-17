import { cookies } from "next/headers";
import { connection, NextResponse } from "next/server";
import { completeLogin, LOGIN_STATE_COOKIE, LoginError, sessionCookie } from "@/lib/auth";
import { createSession, findOwnerByGithubId, updateOwnerLogin } from "@/lib/db/owners";
import { getSecret } from "@/lib/secrets";
import { baseUrl, deployedRepo } from "@/lib/setup/env";

/** GitHub sends the owner back here after they approve the sign-in. */
export async function GET(req: Request): Promise<Response> {
  await connection(); // per request, never prerendered
  const url = new URL(req.url);
  const jar = await cookies();
  const expectedState = jar.get(LOGIN_STATE_COOKIE)?.value;
  const repo = deployedRepo();
  if (!repo) return text("This deployment isn't connected to a GitHub repository.", 503);

  try {
    const s = await completeLogin(
      { code: url.searchParams.get("code"), state: url.searchParams.get("state"), expectedState, redirectUri: `${baseUrl(req)}/login/callback` },
      { repo, getSecret, findOwner: findOwnerByGithubId, updateLogin: updateOwnerLogin, createSession: (id) => createSession(id) },
    );
    const res = NextResponse.redirect(new URL("/setup", req.url), 303);
    const c = sessionCookie(s);
    res.cookies.set(c.name, c.value, c.options);
    res.cookies.set(LOGIN_STATE_COOKIE, "", { httpOnly: true, secure: true, sameSite: "lax", path: "/login", maxAge: 0 });
    return res;
  } catch (e) {
    const msg = e instanceof LoginError ? e.message : "Sign-in failed. Try again from /login.";
    return text(msg, e instanceof LoginError ? e.status : 500);
  }
}

function text(body: string, status: number): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}
