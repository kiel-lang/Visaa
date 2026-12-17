import { z } from "zod";
import type { Inngest } from "inngest";
import { APPROVAL_ACTIONS, TokenIdSchema, type EventDedupeStore, type GetSecret, type OnApprovalAction } from "../types";
import { APPROVAL_ACTION_PREFIX } from "./render";
import { verifySlackSignature } from "./verify";

const DEDUPE_TTL_SECONDS = 24 * 60 * 60;
export const SLACK_EVENT_NAME = "visaaa/slack.event.received";

type Sender = Pick<Inngest, "send">["send"];

export type EventsDeps = {
  getSecret: GetSecret;
  dedupe: EventDedupeStore;
  /** `inngest.send` or a stand-in. */
  send: Sender;
  now?: () => number;
};

export type InteractivityDeps = {
  getSecret: GetSecret;
  onApprovalAction: OnApprovalAction;
  now?: () => number;
};

const EnvelopeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("url_verification"), challenge: z.string() }),
  z.looseObject({
    type: z.literal("event_callback"),
    event_id: z.string().min(1),
    team_id: z.string().optional(),
    event: z.looseObject({ type: z.string() }),
  }),
]);

async function verified(request: Request, getSecret: GetSecret, now?: () => number): Promise<{ rawBody: string } | Response> {
  // Raw body first: the signature covers the exact bytes.
  const rawBody = await request.text();
  const result = verifySlackSignature({
    signingSecret: await getSecret("slack.signing_secret"),
    timestamp: request.headers.get("x-slack-request-timestamp"),
    signature: request.headers.get("x-slack-signature"),
    rawBody,
    now: now?.(),
  });
  if (!result.ok) return Response.json({ error: "invalid signature" }, { status: 401 });
  return { rawBody };
}

/** Slack Events API endpoint: verify, dedupe, ack fast, hand off to Inngest. */
export function createEventsHandler(deps: EventsDeps) {
  return async function POST(request: Request): Promise<Response> {
    const v = await verified(request, deps.getSecret, deps.now);
    if (v instanceof Response) return v;

    let json: unknown;
    try {
      json = JSON.parse(v.rawBody);
    } catch {
      return Response.json({ error: "invalid json" }, { status: 400 });
    }
    const envelope = EnvelopeSchema.safeParse(json);
    if (!envelope.success) return Response.json({ error: "unsupported payload" }, { status: 400 });
    const body = envelope.data;

    if (body.type === "url_verification") return Response.json({ challenge: body.challenge });

    const key = `slack:event:${body.event_id}`;
    if (!(await deps.dedupe.claim(key, DEDUPE_TTL_SECONDS))) return new Response(null, { status: 200 });

    try {
      await deps.send({
        id: key,
        name: SLACK_EVENT_NAME,
        data: { eventId: body.event_id, teamId: body.team_id ?? null, event: body.event },
      });
    } catch {
      // Let Slack retry: the hand-off did not happen.
      await deps.dedupe.release(key).catch(() => undefined);
      return Response.json({ error: "hand-off failed" }, { status: 500 });
    }
    return new Response(null, { status: 200 });
  };
}

const BlockActionsSchema = z.looseObject({
  type: z.literal("block_actions"),
  user: z.looseObject({ id: z.string(), team_id: z.string().optional() }),
  team: z.looseObject({ id: z.string() }).optional(),
  actions: z.array(z.looseObject({ action_id: z.string(), value: z.string().optional() })).min(1),
});

/** Slack interactivity endpoint: verify, parse block_actions, hand to the approval handler. */
export function createInteractivityHandler(deps: InteractivityDeps) {
  return async function POST(request: Request): Promise<Response> {
    const v = await verified(request, deps.getSecret, deps.now);
    if (v instanceof Response) return v;

    const payloadText = new URLSearchParams(v.rawBody).get("payload");
    if (!payloadText) return Response.json({ error: "missing payload" }, { status: 400 });
    let json: unknown;
    try {
      json = JSON.parse(payloadText);
    } catch {
      return Response.json({ error: "invalid json" }, { status: 400 });
    }
    const parsed = BlockActionsSchema.safeParse(json);
    // Other interaction types (view submissions, shortcuts) are not ours: ack and ignore.
    if (!parsed.success) return new Response(null, { status: 200 });
    const p = parsed.data;

    const action = p.actions.find((a) => a.action_id.startsWith(APPROVAL_ACTION_PREFIX));
    if (!action) return new Response(null, { status: 200 });

    const name = action.action_id.slice(APPROVAL_ACTION_PREFIX.length);
    const approvalAction = APPROVAL_ACTIONS.find((a) => a === name);
    const tokenId = TokenIdSchema.safeParse(action.value);
    if (!approvalAction || !tokenId.success) return Response.json({ error: "invalid action" }, { status: 400 });

    await deps.onApprovalAction(tokenId.data, approvalAction, { teamId: p.team?.id ?? p.user.team_id, userId: p.user.id });
    return new Response(null, { status: 200 });
  };
}
