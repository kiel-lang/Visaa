import { describe, expect, it } from "vitest";
import { signSlackBody, verifySlackSignature } from "@/lib/channels/slack/verify";

const secret = "8f742231b10e8888abcd99yyyzzz85a5";
const body = "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J";
const now = 1_700_000_000;
const ts = String(now);

describe("verifySlackSignature", () => {
  it("accepts a good signature", () => {
    const signature = signSlackBody(secret, ts, body);
    expect(verifySlackSignature({ signingSecret: secret, timestamp: ts, signature, rawBody: body, now })).toEqual({ ok: true });
  });

  it("matches the example in Slack's signing documentation", () => {
    const docBody =
      "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
    expect(signSlackBody(secret, "1531420618", docBody)).toBe("v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503");
  });

  it("rejects a bad signature and a tampered body", () => {
    const signature = signSlackBody(secret, ts, body);
    expect(verifySlackSignature({ signingSecret: secret, timestamp: ts, signature, rawBody: body + "x", now })).toEqual({ ok: false, reason: "bad-signature" });
    expect(verifySlackSignature({ signingSecret: "other", timestamp: ts, signature, rawBody: body, now })).toEqual({ ok: false, reason: "bad-signature" });
    expect(verifySlackSignature({ signingSecret: secret, timestamp: ts, signature: "v0=" + "0".repeat(64), rawBody: body, now })).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("rejects a stale timestamp even with a valid signature", () => {
    const old = String(now - 301);
    const signature = signSlackBody(secret, old, body);
    expect(verifySlackSignature({ signingSecret: secret, timestamp: old, signature, rawBody: body, now })).toEqual({ ok: false, reason: "stale" });
    const future = String(now + 301);
    expect(verifySlackSignature({ signingSecret: secret, timestamp: future, signature: signSlackBody(secret, future, body), rawBody: body, now })).toEqual({ ok: false, reason: "stale" });
  });

  it("accepts the edge of the window", () => {
    const edge = String(now - 300);
    expect(verifySlackSignature({ signingSecret: secret, timestamp: edge, signature: signSlackBody(secret, edge, body), rawBody: body, now }).ok).toBe(true);
  });

  it("rejects a replay with a refreshed timestamp (signature no longer matches)", () => {
    const signature = signSlackBody(secret, String(now - 1000), body);
    // Attacker re-sends the old signature with a current timestamp.
    expect(verifySlackSignature({ signingSecret: secret, timestamp: ts, signature, rawBody: body, now })).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("rejects missing and malformed inputs", () => {
    expect(verifySlackSignature({ signingSecret: secret, timestamp: null, signature: "v0=x", rawBody: body, now })).toEqual({ ok: false, reason: "missing" });
    expect(verifySlackSignature({ signingSecret: secret, timestamp: ts, signature: undefined, rawBody: body, now })).toEqual({ ok: false, reason: "missing" });
    expect(verifySlackSignature({ signingSecret: secret, timestamp: "abc", signature: "v0=" + "a".repeat(64), rawBody: body, now })).toEqual({ ok: false, reason: "malformed" });
    expect(verifySlackSignature({ signingSecret: secret, timestamp: ts, signature: "v1=abc", rawBody: body, now })).toEqual({ ok: false, reason: "malformed" });
  });
});
