import { createHmac, generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { appJwt, installationTokens, verifyWebhook } from "../lib/github/app";

describe("verifyWebhook", () => {
  const secret = "s3cret";
  const body = '{"action":"opened"}';
  const good = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

  it("accepts a correct signature", () => expect(verifyWebhook(secret, body, good)).toBe(true));
  it("rejects a missing header", () => expect(verifyWebhook(secret, body, null)).toBe(false));
  it("rejects sha1 format", () => expect(verifyWebhook(secret, body, good.replace("sha256=", "sha1="))).toBe(false));
  it("rejects a tampered body", () => expect(verifyWebhook(secret, body + " ", good)).toBe(false));
  it("rejects the wrong secret", () => expect(verifyWebhook("other", body, good)).toBe(false));
  it("rejects a truncated signature", () => expect(verifyWebhook(secret, body, good.slice(0, -2))).toBe(false));
});

describe("appJwt", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

  it("produces a verifiable RS256 JWT with backdated iat and short exp", () => {
    const jwt = appJwt("12345", pem, 1_000_000);
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toEqual({ iat: 999_940, exp: 1_000_540, iss: "12345" });
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, "base64url"))).toBe(true);
  });

  it("caches installation tokens until near expiry", async () => {
    let calls = 0;
    const token = installationTokens({
      appId: "1",
      privateKey: async () => pem,
      installationId: 9,
      fetch: (async () => {
        calls++;
        return Response.json({ token: `t${calls}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }) as typeof fetch,
    });
    expect(await token()).toBe("t1");
    expect(await token()).toBe("t1");
    expect(calls).toBe(1);
  });
});
