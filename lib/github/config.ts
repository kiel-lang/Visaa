import "server-only";
import { getSecret } from "@/lib/secrets";

/**
 * GitHub settings, read from Supabase Vault (lib/secrets). Setup writes them
 * after the app-manifest flow (lib/setup/github-flow.ts):
 *   github.<kind>.app_id | private_key | slug | webhook_secret | installation_id
 *   github.repository_id
 * Values are never logged; errors name the missing secret, never its value.
 */

export type SecretReader = (name: string) => Promise<string | null>;

export type GitHubWebhookConfig = {
  secret: string;
  installationId: number;
  repositoryId: number;
};

export type GitHubAppConfig = {
  kind: "gatekeeper" | "agent";
  appId: string;
  privateKey: string;
  installationId: number;
  repositoryId: number;
  /** App slug; the bot's login is `${slug}[bot]`. */
  slug: string | null;
};

export class SetupIncompleteError extends Error {
  constructor(readonly missing: string[]) {
    super(`VISAAA setup is not complete: missing ${missing.join(", ")}. Finish the steps at /setup.`);
    this.name = "SetupIncompleteError";
  }
}

const positiveInt = (v: string | null): number | null => {
  if (v === null || !/^\d{1,18}$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

async function readAll(get: SecretReader, names: string[]): Promise<Map<string, string | null>> {
  const values = await Promise.all(names.map((n) => get(n)));
  return new Map(names.map((n, i) => [n, values[i] ?? null]));
}

/** One GitHub App's credentials. Throws SetupIncompleteError naming what is missing. */
export async function githubAppConfig(kind: "gatekeeper" | "agent", get: SecretReader = getSecret): Promise<GitHubAppConfig> {
  const p = `github.${kind}.`;
  const names = [`${p}app_id`, `${p}private_key`, `${p}installation_id`, "github.repository_id", `${p}slug`];
  const v = await readAll(get, names);
  const appId = v.get(`${p}app_id`) ?? null;
  const privateKey = v.get(`${p}private_key`) ?? null;
  const installationId = positiveInt(v.get(`${p}installation_id`) ?? null);
  const repositoryId = positiveInt(v.get("github.repository_id") ?? null);
  const missing: string[] = [];
  if (!appId || !/^\d+$/.test(appId)) missing.push(`${p}app_id`);
  if (!privateKey) missing.push(`${p}private_key`);
  if (!installationId) missing.push(`${p}installation_id`);
  if (!repositoryId) missing.push("github.repository_id");
  if (missing.length) throw new SetupIncompleteError(missing);
  return { kind, appId: appId!, privateKey: privateKey!, installationId: installationId!, repositoryId: repositoryId!, slug: v.get(`${p}slug`) ?? null };
}

/** Webhook settings for the gatekeeper app, or null (the webhook answers 503) until setup is done. */
export async function githubWebhookConfig(get: SecretReader = getSecret): Promise<GitHubWebhookConfig | null> {
  try {
    const v = await readAll(get, ["github.gatekeeper.webhook_secret", "github.gatekeeper.installation_id", "github.repository_id"]);
    const secret = v.get("github.gatekeeper.webhook_secret");
    const installationId = positiveInt(v.get("github.gatekeeper.installation_id") ?? null);
    const repositoryId = positiveInt(v.get("github.repository_id") ?? null);
    if (!secret || !installationId || !repositoryId) return null;
    return { secret, installationId, repositoryId };
  } catch {
    return null;
  }
}
