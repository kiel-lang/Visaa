import { timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { getSecret, putSecret } from "@/lib/secrets";
import { deployedRepo } from "@/lib/setup/env";
import { gateRoute } from "@/lib/setup/gate";
import { completeManifest, installUrl, SetupError } from "@/lib/setup/github-flow";
import { connection } from "next/server";

/** Step 2/2: GitHub sends back a one-time code; store the app and go install it. */
export async function GET(req: Request): Promise<Response> {
  await connection(); // per request, never prerendered
  const url = new URL(req.url);
  const kind = url.searchParams.get("kind");
  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  if (kind !== "gatekeeper" && kind !== "agent") return new Response("unknown app kind", { status: 400 });

  // Gatekeeper: open until claimed, then owner only. Agent: always owner only.
  const denied = await gateRoute(req, kind === "gatekeeper" ? "pre-claim" : "owner");
  if (denied) return denied;
  const jar = await cookies();
  const expected = jar.get(`visaaa_setup_${kind}`)?.value ?? "";
  jar.delete(`visaaa_setup_${kind}`);
  if (!expected || expected.length !== state.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(state))) {
    return new Response("This setup link has expired or was opened in another browser. Start this step again from /setup.", { status: 400 });
  }

  const repo = deployedRepo();
  if (!repo) return new Response("This deployment isn't connected to a GitHub repository.", { status: 503 });

  try {
    const app = await completeManifest(kind, code, { repo, putSecret, getSecret });
    return Response.redirect(installUrl(app.slug), 303);
  } catch (e) {
    // The person sees a plain message; the log keeps the cause (codes and messages, never secret values).
    console.error(`setup: creating the ${kind} app failed`, e instanceof Error ? `${e.name}: ${e.message}${"code" in e ? ` (${String(e.code)})` : ""}` : String(e));
    const msg = e instanceof SetupError ? e.message : "Something went wrong creating the app. Start this step again.";
    return new Response(msg, { status: 400 });
  }
}
