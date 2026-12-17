import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { baseUrl, deployedRepo } from "@/lib/setup/env";
import { gateRoute } from "@/lib/setup/gate";
import { buildManifest, manifestPostUrl, type AppKind } from "@/lib/setup/github-flow";
import { connection } from "next/server";

/**
 * Step 1/2 of creating a GitHub App: render a self-submitting form that posts
 * our manifest to GitHub under the repository owner's account. A random state
 * value in an httpOnly cookie protects the callback against CSRF.
 */
export async function GET(req: Request): Promise<Response> {
  await connection(); // per request, never prerendered
  const url = new URL(req.url);
  const kind = url.searchParams.get("kind");
  if (kind !== "gatekeeper" && kind !== "agent") return new Response("unknown app kind", { status: 400 });
  // Gatekeeper: open until claimed, then owner only. Agent: always owner only.
  const denied = await gateRoute(req, kind === "gatekeeper" ? "pre-claim" : "owner");
  if (denied) return denied;
  const ownerType = url.searchParams.get("ownerType") === "Organization" ? "Organization" : "User";

  const repo = deployedRepo();
  if (!repo) return new Response("This deployment isn't connected to a GitHub repository.", { status: 503 });

  const state = randomBytes(24).toString("base64url");
  (await cookies()).set(`visaaa_setup_${kind}`, state, { httpOnly: true, secure: true, sameSite: "lax", path: "/setup/github", maxAge: 3600 });

  const manifest = JSON.stringify(buildManifest(kind as AppKind, baseUrl(req), repo));
  const action = manifestPostUrl(ownerType, repo.owner, state);
  const html = `<!doctype html><meta charset="utf-8"><title>Create GitHub App</title>
<body style="font-family:system-ui;padding:2rem">
<form id="f" method="post" action="${escapeAttr(action)}">
<input type="hidden" name="manifest" value="${escapeAttr(manifest)}">
<p>Taking you to GitHub to create the ${kind} app for <b>${escapeAttr(repo.owner)}/${escapeAttr(repo.name)}</b>…</p>
<button type="submit">Continue to GitHub</button>
</form><script>document.getElementById("f").submit()</script></body>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
