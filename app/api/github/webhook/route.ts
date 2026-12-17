import { PullRequestWebhookSchema, verifyWebhook } from "@/lib/github/app";
import { inngest } from "@/lib/inngest";
import { githubWebhookConfig } from "@/lib/github/config";

/**
 * Gatekeeper webhook. Verifies the signature over the raw body, binds the
 * delivery to our installation and repository, and hands off to a durable
 * job keyed by delivery id. It never decides anything itself.
 */
const PR_ACTIONS = new Set(["opened", "reopened", "synchronize", "ready_for_review", "edited"]);
const REVIEW_ACTIONS = new Set(["submitted", "dismissed", "edited"]);

export async function POST(req: Request): Promise<Response> {
  const cfg = await githubWebhookConfig();
  if (!cfg) return new Response("not configured", { status: 503 });

  const raw = await req.text();
  if (raw.length > 5_000_000) return new Response("too large", { status: 413 });
  if (!verifyWebhook(cfg.secret, raw, req.headers.get("x-hub-signature-256"))) {
    return new Response("bad signature", { status: 401 });
  }

  const event = req.headers.get("x-github-event") ?? "";
  const delivery = req.headers.get("x-github-delivery") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(delivery)) return new Response("bad delivery id", { status: 400 });
  if (event === "ping") return Response.json({ ok: true });
  if (event !== "pull_request" && event !== "pull_request_review") return Response.json({ ignored: event });

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("bad json", { status: 400 });
  }
  const parsed = PullRequestWebhookSchema.safeParse(body);
  if (!parsed.success) return new Response("unexpected payload", { status: 400 });
  const p = parsed.data;

  if (p.installation.id !== cfg.installationId || p.repository.id !== cfg.repositoryId) {
    return new Response("wrong installation or repository", { status: 403 });
  }
  const relevant = event === "pull_request" ? PR_ACTIONS.has(p.action) : REVIEW_ACTIONS.has(p.action);
  if (!relevant) return Response.json({ ignored: `${event}.${p.action}` });

  // Inngest dedupes on the event id, so a redelivered webhook runs once.
  await inngest.send({ id: `gh-${delivery}`, name: "visaaa/github.pr.changed", data: { pr: p.pull_request.number } });
  return Response.json({ queued: true });
}
