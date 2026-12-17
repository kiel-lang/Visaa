import "@/lib/bootstrap";
import { z } from "zod";
import { requireOwner } from "@/lib/auth";
import { approvalActionDeps } from "@/lib/bootstrap";
import { handleApprovalAction } from "@/lib/approvals/actions";
import { APPROVAL_ACTIONS } from "@/lib/channels/types";

/**
 * Web inbox decision on one approval. Owner session only (requireOwner);
 * the same handler as the Slack buttons. Accepts a form post from the inbox
 * (redirects back) or JSON `{ "action": "allow" | "reject" | "later" }`.
 */

const IdSchema = z.uuid();
const ActionSchema = z.enum(APPROVAL_ACTIONS);

/** Same-origin check for cookie-authenticated posts (defense against CSRF). */
function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) return req.headers.get("sec-fetch-site") === "same-origin";
  try {
    const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

const STATUS = { "not-owner": 403, "not-found": 404, "already-handled": 409 } as const;

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await requireOwner();
  if (!auth.ok) return auth.response;
  if (!sameOrigin(req)) return Response.json({ error: "cross-origin request refused" }, { status: 403 });

  const id = IdSchema.safeParse((await ctx.params).id);
  if (!id.success) return Response.json({ error: "invalid approval id" }, { status: 400 });

  const isForm = (req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded");
  let raw: unknown;
  if (isForm) raw = (await req.formData().catch(() => null))?.get("action");
  else raw = ((await req.json().catch(() => null)) as { action?: unknown } | null)?.action;
  const action = ActionSchema.safeParse(raw);
  if (!action.success) return Response.json({ error: "invalid action" }, { status: 400 });

  const result = await handleApprovalAction(id.data, action.data, { kind: "web", ownerId: auth.ownerId }, approvalActionDeps);
  if (isForm) return Response.redirect(new URL("/console/inbox", req.url), 303);
  if (!result.ok) return Response.json({ error: result.reason }, { status: STATUS[result.reason] });
  return Response.json(result);
}
