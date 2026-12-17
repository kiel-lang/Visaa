import { describe, expect, it, vi } from "vitest";
import { createEventsHandler, createInteractivityHandler } from "@/lib/channels/slack/handlers";
import { signSlackBody } from "@/lib/channels/slack/verify";
import { SlackChannel } from "@/lib/channels/slack/channel";
import type { EventDedupeStore } from "@/lib/channels/types";

const secret = "signing-secret";
const now = 1_700_000_000;
const getSecret = vi.fn(async (name: string) => (name === "slack.signing_secret" ? secret : "xoxb-test"));

function signed(body: string, opts: { ts?: number; sig?: string } = {}): Request {
  const ts = String(opts.ts ?? now);
  return new Request("https://example.test/api/slack", {
    method: "POST",
    headers: { "x-slack-request-timestamp": ts, "x-slack-signature": opts.sig ?? signSlackBody(secret, ts, body), "content-type": "application/json" },
    body,
  });
}

function store(): EventDedupeStore & { seen: Set<string> } {
  const seen = new Set<string>();
  return {
    seen,
    claim: vi.fn(async (k: string) => (seen.has(k) ? false : (seen.add(k), true))),
    release: vi.fn(async (k: string) => void seen.delete(k)),
  };
}

const eventBody = JSON.stringify({ type: "event_callback", event_id: "Ev1", team_id: "T1", event: { type: "message", user: "U1", text: "hi" } });

describe("events route", () => {
  const mk = (dedupe = store(), send = vi.fn(async () => ({ ids: ["x"] }))) => ({
    dedupe,
    send,
    handler: createEventsHandler({ getSecret, dedupe, send: send as never, now: () => now }),
  });

  it("answers url_verification", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "abc" });
    const res = await mk().handler(signed(body));
    expect(await res.json()).toEqual({ challenge: "abc" });
  });

  it("rejects a bad signature and a stale one", async () => {
    const { handler, send } = mk();
    expect((await handler(signed(eventBody, { sig: "v0=" + "0".repeat(64) }))).status).toBe(401);
    expect((await handler(signed(eventBody, { ts: now - 1000 }))).status).toBe(401);
    expect(send).not.toHaveBeenCalled();
  });

  it("hands the event to Inngest and acks 200", async () => {
    const { handler, send } = mk();
    const res = await handler(signed(eventBody));
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledWith({ id: "slack:event:Ev1", name: "visaaa/slack.event.received", data: { eventId: "Ev1", teamId: "T1", event: { type: "message", user: "U1", text: "hi" } } });
  });

  it("dedupes a retried event_id", async () => {
    const { handler, send } = mk();
    await handler(signed(eventBody));
    const again = await handler(signed(eventBody));
    expect(again.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("releases the key and returns 500 when the hand-off fails", async () => {
    const dedupe = store();
    const { handler } = mk(dedupe, vi.fn(async () => Promise.reject(new Error("down"))));
    expect((await handler(signed(eventBody))).status).toBe(500);
    expect(dedupe.seen.size).toBe(0);
  });

  it("400s on unsupported payloads", async () => {
    expect((await mk().handler(signed(JSON.stringify({ type: "nope" })))).status).toBe(400);
    expect((await mk().handler(signed("not json"))).status).toBe(400);
  });
});

describe("interactivity route", () => {
  const token = "tok_abcdefghijklmnop";
  const payload = (over: object = {}) =>
    "payload=" +
    encodeURIComponent(
      JSON.stringify({
        type: "block_actions",
        user: { id: "U9" },
        team: { id: "T1" },
        actions: [{ action_id: "visaaa.approval.allow", value: token }],
        ...over,
      }),
    );
  const mk = () => {
    const onApprovalAction = vi.fn(async () => undefined);
    return { onApprovalAction, handler: createInteractivityHandler({ getSecret, onApprovalAction, now: () => now }) };
  };

  it("hands a verified block_action to the approval handler", async () => {
    const { handler, onApprovalAction } = mk();
    const res = await handler(signed(payload()));
    expect(res.status).toBe(200);
    expect(onApprovalAction).toHaveBeenCalledWith(token, "allow", { teamId: "T1", userId: "U9" });
  });

  it("rejects a bad signature without calling the handler", async () => {
    const { handler, onApprovalAction } = mk();
    expect((await handler(signed(payload(), { sig: "v0=" + "1".repeat(64) }))).status).toBe(401);
    expect(onApprovalAction).not.toHaveBeenCalled();
  });

  it("rejects an invalid token id or unknown action", async () => {
    const { handler, onApprovalAction } = mk();
    expect((await handler(signed(payload({ actions: [{ action_id: "visaaa.approval.allow", value: "short" }] })))).status).toBe(400);
    expect((await handler(signed(payload({ actions: [{ action_id: "visaaa.approval.delete", value: token }] })))).status).toBe(400);
    expect(onApprovalAction).not.toHaveBeenCalled();
  });

  it("ignores other interaction types and other buttons", async () => {
    const { handler, onApprovalAction } = mk();
    expect((await handler(signed(payload({ type: "view_submission" })))).status).toBe(200);
    expect((await handler(signed(payload({ actions: [{ action_id: "other", value: "x" }] })))).status).toBe(200);
    expect(onApprovalAction).not.toHaveBeenCalled();
  });
});

describe("SlackChannel", () => {
  const card = { tokenId: "tok_abcdefghijklmnop", title: "T", lane: "owner" as const, facts: [], irreversible: [], actions: ["allow" as const] };

  it("posts with the injected token and never touches the real network", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true, ts: "1.2", channel: "C1" }));
    const ch = new SlackChannel({ getSecret, fetch: fetchMock as never });
    const ref = await ch.requestApproval({ channel: "slack", channelId: "C1" }, card);
    expect(ref).toEqual({ channel: "slack", conversation: "C1", id: "1.2" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://slack.com/api/chat.postMessage");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer xoxb-test");
    expect(JSON.parse(init.body as string).blocks).toBeDefined();
  });

  it("escapes send text, updates cards and surfaces Slack errors", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true, ts: "1.2", channel: "C1" }));
    const ch = new SlackChannel({ getSecret, fetch: fetchMock as never });
    await ch.send({ channel: "slack", channelId: "C1" }, { text: "<!channel> hi" });
    expect(JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).text).toContain("&lt;!channel&gt;");
    await ch.updateApproval({ channel: "slack", conversation: "C1", id: "1.2" }, "approved");
    expect((fetchMock.mock.calls[1] as unknown as [string])[0]).toBe("https://slack.com/api/chat.update");
    const bad = new SlackChannel({ getSecret, fetch: (async () => Response.json({ ok: false, error: "channel_not_found" })) as never });
    await expect(bad.send({ channel: "slack", channelId: "C1" }, { text: "x" })).rejects.toThrow("channel_not_found");
    await expect(ch.send({ channel: "web", ownerId: "o" }, { text: "x" })).rejects.toThrow();
  });
});
