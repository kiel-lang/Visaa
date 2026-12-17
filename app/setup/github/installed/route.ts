import { connection, NextResponse } from "next/server";
import { sessionCookie } from "@/lib/auth";
import { claimInstallation, ClaimRefused, recordAgentInstallation } from "@/lib/db/owners";
import { getSecret, putSecret } from "@/lib/secrets";
import { deployedRepo } from "@/lib/setup/env";
import { gateRoute } from "@/lib/setup/gate";
import { claimOwner, SetupError, verifyAgentInstallation } from "@/lib/setup/github-flow";
import { appTokenFromVault, applyMainRuleset } from "@/lib/setup/ruleset";

/**
 * GitHub returns here after an app is installed.
 * - Gatekeeper: user authorization is on, so this also claims the owner. The
 *   claim is persisted (installation row, owner, session) in one transaction
 *   BEFORE any secret is overwritten, so a refused claim changes nothing.
 *   Then the ruleset on main is created or updated.
 * - Agent: owner only. The installation id is verified with the agent app's
 *   own JWT.
 */
export async function GET(req: Request): Promise<Response> {
  await connection(); // per request, never prerendered
  const url = new URL(req.url);
  const installationId = Number(url.searchParams.get("installation_id"));
  if (!Number.isSafeInteger(installationId) || installationId <= 0) return text("missing installation", 400);

  const repo = deployedRepo();
  if (!repo) return text("This deployment isn't connected to a GitHub repository.", 503);
  const deps = { repo, putSecret, getSecret };

  try {
    if (url.searchParams.get("kind") === "agent") {
      const denied = await gateRoute(req, "owner");
      if (denied) return denied;
      const v = await verifyAgentInstallation(installationId, deps);
      const appId = Number(await getSecret("github.agent.app_id"));
      await putSecret("github.agent.installation_id", String(v.installationId));
      await recordAgentInstallation(appId, v.installationId);
      return Response.redirect(new URL("/setup?done=agent", req.url), 303);
    }

    const code = url.searchParams.get("code");
    if (!code) return text("GitHub didn't send a sign-in code. Reinstall the gatekeeper app.", 400);
    const claim = await claimOwner({ code, installationId }, deps);
    const appId = Number(await getSecret("github.gatekeeper.app_id"));
    if (!Number.isSafeInteger(appId) || appId <= 0) return text("Create the gatekeeper app first.", 400);

    const session = await claimInstallation({
      repo: `${repo.owner}/${repo.name}`,
      repositoryId: claim.repositoryId,
      gatekeeperAppId: appId,
      gatekeeperInstallationId: claim.installationId,
      githubId: claim.githubId,
      githubLogin: claim.githubLogin,
    });
    await putSecret("github.gatekeeper.installation_id", String(claim.installationId));
    await putSecret("github.repository_id", String(claim.repositoryId));

    // Protect main. A failure here doesn't undo the claim: the wizard shows
    // the "Protect main" step with a retry button.
    let protectedMain = false;
    try {
      const token = await appTokenFromVault("gatekeeper", getSecret);
      if (token) {
        await applyMainRuleset({ repo, gatekeeperAppId: appId, token });
        protectedMain = true;
      }
    } catch {
      protectedMain = false;
    }

    const res = NextResponse.redirect(new URL(`/setup?done=${protectedMain ? "claimed" : "claimed-unprotected"}`, req.url), 303);
    const c = sessionCookie(session);
    res.cookies.set(c.name, c.value, c.options);
    return res;
  } catch (e) {
    // The person sees a plain message; the log keeps the cause (codes and messages, never secret values).
    console.error("setup: finishing the app install failed", e instanceof Error ? `${e.name}: ${e.message}${"code" in e ? ` (${String(e.code)})` : ""}` : String(e));
    const msg = e instanceof SetupError || e instanceof ClaimRefused ? e.message : "Something went wrong finishing the install.";
    return text(msg, e instanceof ClaimRefused ? 403 : 400);
  }
}

function text(body: string, status: number): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}
