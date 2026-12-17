import { createHmac, createPrivateKey, sign, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * GitHub App authentication and webhook verification.
 * VISAAA uses two apps (see docs/ARCHITECTURE.md): the agent app opens PRs,
 * the gatekeeper app alone publishes the required status and merges.
 */

/** RS256 app JWT, valid 9 minutes, backdated 60 s for clock skew. */
export function appJwt(appId: string, privateKeyPem: string, now = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const data = `${header}.${payload}`;
  const signature = sign("RSA-SHA256", Buffer.from(data), createPrivateKey(privateKeyPem));
  return `${data}.${b64url(signature)}`;
}

const TokenSchema = z.object({ token: z.string().min(1), expires_at: z.string() });

/**
 * Installation access token, cached until five minutes before expiry.
 * Optionally narrowed to one repository and explicit permissions.
 */
export function installationTokens(opts: {
  appId: string;
  privateKey: () => Promise<string>;
  installationId: number;
  repositoryIds?: number[];
  permissions?: Record<string, "read" | "write">;
  fetch?: typeof fetch;
}) {
  let cached: { token: string; until: number } | undefined;
  return async function token(): Promise<string> {
    if (cached && Date.now() < cached.until) return cached.token;
    const jwt = appJwt(opts.appId, await opts.privateKey());
    const res = await (opts.fetch ?? fetch)(`https://api.github.com/app/installations/${opts.installationId}/access_tokens`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${jwt}`, "x-github-api-version": "2022-11-28" },
      body: JSON.stringify({
        ...(opts.repositoryIds ? { repository_ids: opts.repositoryIds } : {}),
        ...(opts.permissions ? { permissions: opts.permissions } : {}),
      }),
    });
    if (!res.ok) throw new Error(`installation token request failed: HTTP ${res.status}`);
    const t = TokenSchema.parse(await res.json());
    cached = { token: t.token, until: Date.parse(t.expires_at) - 5 * 60_000 };
    return t.token;
  };
}

/** Verify X-Hub-Signature-256 over the raw body. Timing-safe. */
export function verifyWebhook(secret: string, rawBody: string | Uint8Array, signatureHeader: string | null): boolean {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const given = Buffer.from(signatureHeader);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** The fields a webhook may tell us. Everything else is re-read from the API. */
export const PullRequestWebhookSchema = z.object({
  action: z.string(),
  installation: z.object({ id: z.number().int() }),
  repository: z.object({ id: z.number().int(), full_name: z.string() }),
  pull_request: z.object({ number: z.number().int() }),
});

export const ReviewWebhookSchema = PullRequestWebhookSchema;

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}
