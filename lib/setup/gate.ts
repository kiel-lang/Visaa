import "server-only";
import { requireOwner, type OwnerAuth } from "@/lib/auth";
import { isClaimed } from "@/lib/db/owners";

/**
 * Who may use a setup step. Before anyone has claimed this install, steps
 * 1-4 (checks, database, create and install the gatekeeper app) are open:
 * there is no owner yet, and the claim itself is checked against GitHub.
 * After the claim, every step needs a signed-in owner.
 */
export type SetupAccess = { claimed: boolean; owner: Extract<OwnerAuth, { ok: true }> | null };

export async function setupAccess(): Promise<SetupAccess> {
  const claimed = await isClaimed();
  const auth = await requireOwner();
  return { claimed, owner: auth.ok ? auth : null };
}

/** For pre-claim steps: allowed before the claim, owner-only after. */
export async function canUsePreClaimStep(): Promise<boolean> {
  const a = await setupAccess();
  return !a.claimed || a.owner !== null;
}

/** For route handlers: a redirect to sign in, or null when allowed. */
export async function gateRoute(req: Request, step: "pre-claim" | "owner"): Promise<Response | null> {
  const a = await setupAccess();
  const ok = step === "pre-claim" ? !a.claimed || a.owner !== null : a.owner !== null;
  if (ok) return null;
  return Response.redirect(new URL("/login", req.url), 303);
}
