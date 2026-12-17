import { timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { z } from "zod";
import type { OwnerRef } from "@/lib/channels/types";
import type { RepoRef } from "@/lib/setup/github-flow";
import { verifySession, type NewSession, type SessionOwner } from "@/lib/db/owners";

/**
 * Owner authentication for the web console, setup and API routes.
 *
 * A session is a random token in an httpOnly, Secure, SameSite=Lax cookie.
 * Only its sha256 is stored (lib/db/owners). Every check looks the hash up,
 * requires it unexpired and unrevoked, and rechecks the owner row.
 *
 * Login is the GitHub OAuth web flow of the gatekeeper app. It signs in
 * existing owners only, and rechecks live that they are still an admin of
 * the deployed repository.
 */

export const SESSION_COOKIE = "visaaa_session";
export const LOGIN_STATE_COOKIE = "visaaa_login_state";

type Unauthorized = { ok: false; response: Response };
/** What route handlers need (unchanged shape; stubs in tests construct it). */
export type OwnerCheck = { ok: true; owner: OwnerRef } | Unauthorized;
/** What requireOwner returns: an OwnerCheck that also carries the owner id and login. */
export type OwnerAuth = { ok: true; owner: OwnerRef; ownerId: string; githubLogin: string } | Unauthorized;

export type AuthDeps = {
  readCookie?: (name: string) => Promise<string | undefined>;
  verify?: (token: string) => Promise<SessionOwner | null>;
};

const unauthorized = (): OwnerAuth => ({ ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) });

async function readRequestCookie(name: string): Promise<string | undefined> {
  return (await cookies()).get(name)?.value;
}

/**
 * The signed-in owner, or a 401 response. Never throws for a bad or missing
 * session; a database failure is reported as 401 too (fail closed).
 * The VISAAA_DEV_OWNER bypass works under NODE_ENV=test only.
 */
export async function requireOwner(deps: AuthDeps = {}): Promise<OwnerAuth> {
  if (process.env.NODE_ENV === "test" && process.env.VISAAA_DEV_OWNER === "1") {
    return { ok: true, owner: { id: "dev-owner", githubLogin: "dev-owner" }, ownerId: "dev-owner", githubLogin: "dev-owner" };
  }
  let session: SessionOwner | null = null;
  try {
    const token = await (deps.readCookie ?? readRequestCookie)(SESSION_COOKIE);
    if (token) session = await (deps.verify ?? verifySession)(token);
  } catch (e) {
    // Rendering bailouts (e.g. prerender signals) must propagate.
    if (e instanceof Error && "digest" in e) throw e;
    session = null;
  }
  if (!session) return unauthorized();
  return {
    ok: true,
    owner: { id: session.ownerId, githubLogin: session.githubLogin },
    ownerId: session.ownerId,
    githubLogin: session.githubLogin,
  };
}

/** Cookie attributes for the console session. */
export function sessionCookie(s: NewSession) {
  return {
    name: SESSION_COOKIE,
    value: s.token,
    options: { httpOnly: true, secure: true, sameSite: "lax" as const, path: "/", expires: s.expiresAt },
  };
}

/* ------------------------------------------------------------------ */
/* GitHub OAuth login                                                   */
/* ------------------------------------------------------------------ */

export class LoginError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** Constant-time state comparison. Empty or missing values never match. */
export function stateMatches(expected: string | undefined | null, given: string | undefined | null): boolean {
  if (!expected || !given || expected.length !== given.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}

export function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const u = new URL("https://github.com/login/oauth/authorize");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("state", state);
  u.searchParams.set("allow_signup", "false");
  return u.toString();
}

export type LoginDeps = {
  fetch?: typeof fetch;
  repo: RepoRef;
  getSecret: (name: string) => Promise<string | null>;
  findOwner: (githubId: number) => Promise<SessionOwner | null>;
  updateLogin: (ownerId: string, githubLogin: string) => Promise<void>;
  createSession: (ownerId: string) => Promise<NewSession>;
};

const UserSchema = z.object({ login: z.string(), id: z.number().int().positive(), type: z.string() });

/**
 * Finish the OAuth callback. Order matters: the state is checked before any
 * network call, so a forged callback costs nothing and learns nothing.
 */
export async function completeLogin(
  args: { code: string | null; state: string | null; expectedState: string | undefined; redirectUri: string },
  deps: LoginDeps,
): Promise<SessionOwner & NewSession> {
  if (!stateMatches(args.expectedState, args.state)) {
    throw new LoginError("This sign-in link has expired or was opened in another browser. Go to /login and try again.");
  }
  if (!args.code || !/^[A-Za-z0-9_-]{1,100}$/.test(args.code)) throw new LoginError("GitHub didn't send a sign-in code. Try again.");
  const f = deps.fetch ?? fetch;
  const [clientId, clientSecret] = await Promise.all([deps.getSecret("github.gatekeeper.client_id"), deps.getSecret("github.gatekeeper.client_secret")]);
  if (!clientId || !clientSecret) throw new LoginError("Sign-in isn't set up yet. Finish setup first.", 503);

  const tokRes = await f("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code: args.code, redirect_uri: args.redirectUri }),
  });
  const tok = z.object({ access_token: z.string().min(1) }).safeParse(await tokRes.json().catch(() => null));
  if (!tokRes.ok || !tok.success) throw new LoginError("GitHub sign-in didn't complete. Try again.");
  const gh = (path: string) =>
    f(`https://api.github.com${path}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${tok.data.access_token}`, "x-github-api-version": "2022-11-28" },
    });

  const userRes = await gh("/user");
  const user = UserSchema.safeParse(await userRes.json().catch(() => null));
  if (!userRes.ok || !user.success) throw new LoginError("Couldn't read your GitHub account. Try again.");

  const owner = await deps.findOwner(user.data.id);
  if (!owner) throw new LoginError(`${user.data.login} isn't an owner of this VISAAA.`, 403);

  const permRes = await gh(`/repos/${deps.repo.owner}/${deps.repo.name}/collaborators/${encodeURIComponent(user.data.login)}/permission`);
  const perm = z.object({ permission: z.string() }).safeParse(await permRes.json().catch(() => null));
  if (!permRes.ok || !perm.success || perm.data.permission !== "admin") {
    throw new LoginError(`${user.data.login} is no longer an admin of ${deps.repo.owner}/${deps.repo.name}, so they can't sign in.`, 403);
  }
  if (owner.githubLogin !== user.data.login) await deps.updateLogin(owner.ownerId, user.data.login);
  const s = await deps.createSession(owner.ownerId);
  return { ownerId: owner.ownerId, githubLogin: user.data.login, ...s };
}
