import { z } from "zod";
import { appJwt } from "../github/app";

/**
 * Setup for the two GitHub Apps via the app-manifest flow, and the owner
 * claim. No secrets exist at deploy time, so trust is anchored in GitHub:
 *
 * 1. Each app is created from a manifest under the account that owns the
 *    deployed repository (VERCEL_GIT_REPO_OWNER), and is private. After the
 *    manifest conversion we check the app's owner is that account, so an
 *    app created by anyone else is refused.
 * 2. The gatekeeper app asks for user authorization during install. The
 *    person who installs it is the owner only if GitHub says they are an
 *    admin of the deployed repository and the installation covers it.
 * 3. The agent app's installation id from the redirect is never trusted: it
 *    is checked with the app's own JWT.
 */

export type AppKind = "gatekeeper" | "agent";
export type RepoRef = { owner: string; name: string };

export function buildManifest(kind: AppKind, baseUrl: string, repo: RepoRef) {
  const suffix = kind === "gatekeeper" ? "gatekeeper" : "agent";
  const common = {
    // GitHub app names are global; keep within 34 chars.
    name: `visaaa-${repo.name}`.slice(0, 34 - suffix.length - 1) + `-${suffix}`,
    url: baseUrl,
    public: false,
    redirect_url: `${baseUrl}/setup/github/created?kind=${kind}`,
    setup_on_update: false,
  };
  if (kind === "gatekeeper") {
    return {
      ...common,
      description: "VISAAA change control: checks every proposed change and merges only what is allowed.",
      hook_attributes: { url: `${baseUrl}/api/github/webhook`, active: true },
      // The install callback claims the owner; /login/callback signs owners in later.
      callback_urls: [`${baseUrl}/setup/github/installed`, `${baseUrl}/login/callback`],
      setup_url: `${baseUrl}/setup/github/installed`,
      request_oauth_on_install: true,
      default_permissions: {
        contents: "write",
        pull_requests: "write",
        statuses: "write",
        administration: "write", // creates and verifies the ruleset on main
        metadata: "read",
      },
      default_events: ["pull_request", "pull_request_review"],
    };
  }
  return {
    ...common,
    description: "VISAAA agent: proposes changes to agent settings as pull requests.",
    hook_attributes: { url: `${baseUrl}/api/github/webhook`, active: false },
    setup_url: `${baseUrl}/setup/github/installed?kind=agent`,
    request_oauth_on_install: false,
    default_permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    default_events: [],
  };
}

/** Where to POST the manifest form: the repo owner's org, or the user account. */
export function manifestPostUrl(ownerType: "User" | "Organization", owner: string, state: string): string {
  const path = ownerType === "Organization" ? `/organizations/${encodeURIComponent(owner)}/settings/apps/new` : "/settings/apps/new";
  return `https://github.com${path}?state=${encodeURIComponent(state)}`;
}

export const ConversionSchema = z.object({
  id: z.number().int(),
  slug: z.string(),
  client_id: z.string(),
  client_secret: z.string(),
  webhook_secret: z.string().nullable(),
  pem: z.string(),
  owner: z.object({ login: z.string(), id: z.number().int() }),
  html_url: z.string(),
});
export type Conversion = z.infer<typeof ConversionSchema>;

export type SetupDeps = {
  fetch?: typeof fetch;
  repo: RepoRef;
  putSecret: (name: string, value: string) => Promise<void>;
  getSecret: (name: string) => Promise<string | null>;
};

/** Exchange the manifest code; refuse apps not owned by the repo's account. */
export async function completeManifest(kind: AppKind, code: string, deps: SetupDeps): Promise<Conversion> {
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(code)) throw new SetupError("That link is malformed. Start this step again.");
  const res = await (deps.fetch ?? fetch)(`https://api.github.com/app-manifests/${code}/conversions`, {
    method: "POST",
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
  });
  if (!res.ok) throw new SetupError(`GitHub didn't accept the app setup (HTTP ${res.status}). The link expires after an hour; start this step again.`);
  const app = ConversionSchema.parse(await res.json());
  if (app.owner.login.toLowerCase() !== deps.repo.owner.toLowerCase()) {
    throw new SetupError(
      `The app was created under "${app.owner.login}", but this VISAAA belongs to "${deps.repo.owner}". Create it while signed in to GitHub as an admin of ${deps.repo.owner}. You can delete the extra app in GitHub settings.`,
    );
  }
  const p = `github.${kind}.`;
  await deps.putSecret(`${p}app_id`, String(app.id));
  await deps.putSecret(`${p}slug`, app.slug);
  await deps.putSecret(`${p}client_id`, app.client_id);
  await deps.putSecret(`${p}client_secret`, app.client_secret);
  await deps.putSecret(`${p}private_key`, app.pem);
  if (app.webhook_secret) await deps.putSecret(`${p}webhook_secret`, app.webhook_secret);
  return app;
}

export function installUrl(slug: string): string {
  return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
}

const UserSchema = z.object({ login: z.string(), id: z.number().int(), type: z.string() });
const InstallReposSchema = z.object({ repositories: z.array(z.object({ id: z.number().int(), full_name: z.string() })) });

export type OwnerClaim = { githubLogin: string; githubId: number; installationId: number; repositoryId: number };

/**
 * Gatekeeper install with user authorization. Returns the verified owner, or
 * throws. Checks, all against GitHub:
 *  - the OAuth code is real (token exchange with our client secret)
 *  - the installation is visible to that user and covers the deployed repo
 *  - the user is an admin of the deployed repo
 */
export async function claimOwner(args: { code: string; installationId: number }, deps: SetupDeps): Promise<OwnerClaim> {
  const f = deps.fetch ?? fetch;
  const [clientId, clientSecret] = await Promise.all([deps.getSecret("github.gatekeeper.client_id"), deps.getSecret("github.gatekeeper.client_secret")]);
  if (!clientId || !clientSecret) throw new SetupError("Create the gatekeeper app first.");

  const tokRes = await f("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code: args.code }),
  });
  const tok = z.object({ access_token: z.string().min(1) }).safeParse(await tokRes.json().catch(() => null));
  if (!tokRes.ok || !tok.success) throw new SetupError("GitHub sign-in didn't complete. Try installing again.");
  const gh = (path: string) =>
    f(`https://api.github.com${path}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${tok.data.access_token}`, "x-github-api-version": "2022-11-28" },
    });

  const user = UserSchema.parse(await (await gh("/user")).json());
  if (user.type !== "User") throw new SetupError("Only a person can claim this VISAAA.");

  const full = `${deps.repo.owner}/${deps.repo.name}`.toLowerCase();
  const reposRes = await gh(`/user/installations/${args.installationId}/repositories?per_page=100`);
  if (!reposRes.ok) throw new SetupError("That installation isn't visible to your GitHub account.");
  const repo = InstallReposSchema.parse(await reposRes.json()).repositories.find((r) => r.full_name.toLowerCase() === full);
  if (!repo) throw new SetupError(`Install the app on ${full} (choose "Only select repositories" and pick it).`);

  const permRes = await gh(`/repos/${deps.repo.owner}/${deps.repo.name}/collaborators/${encodeURIComponent(user.login)}/permission`);
  const perm = z.object({ permission: z.string() }).safeParse(await permRes.json().catch(() => null));
  if (!permRes.ok || !perm.success || perm.data.permission !== "admin") {
    throw new SetupError(`${user.login} isn't an admin of ${full}, so they can't claim it.`);
  }
  return { githubLogin: user.login, githubId: user.id, installationId: args.installationId, repositoryId: repo.id };
}

/** Agent app install: verify the installation id with the app's own JWT. */
export async function verifyAgentInstallation(installationId: number, deps: SetupDeps): Promise<{ installationId: number; repositoryId: number }> {
  const f = deps.fetch ?? fetch;
  const [appId, pem] = await Promise.all([deps.getSecret("github.agent.app_id"), deps.getSecret("github.agent.private_key")]);
  if (!appId || !pem) throw new SetupError("Create the agent app first.");
  const jwt = appJwt(appId, pem);
  const tokRes = await f(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${jwt}`, "x-github-api-version": "2022-11-28" },
  });
  if (!tokRes.ok) throw new SetupError("That installation doesn't belong to your agent app.");
  const { token } = z.object({ token: z.string() }).parse(await tokRes.json());
  const repos = InstallReposSchema.parse(
    await (
      await f("https://api.github.com/installation/repositories?per_page=100", {
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
      })
    ).json(),
  ).repositories;
  const full = `${deps.repo.owner}/${deps.repo.name}`.toLowerCase();
  const repo = repos.find((r) => r.full_name.toLowerCase() === full);
  if (!repo) throw new SetupError(`Install the agent app on ${full}.`);
  if (repos.length > 1) throw new SetupError(`Install the agent app on ${full} only, not on other repositories.`);
  return { installationId, repositoryId: repo.id };
}

/** The ruleset VISAAA requires on the default branch. Doctor verifies it. */
export function mainRuleset(gatekeeperAppId: number) {
  return {
    name: "visaaa-change-control",
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    rules: [
      { type: "deletion" },
      { type: "non_fast_forward" },
      { type: "pull_request", parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: true, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: false } },
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: [{ context: "visaaa/change-control", integration_id: gatekeeperAppId }],
        },
      },
    ],
    bypass_actors: [],
  };
}

export class SetupError extends Error {}
