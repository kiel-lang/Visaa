import { z } from "zod";
import { installationTokens } from "../github/app";
import { mainRuleset, type AppKind, type RepoRef } from "./github-flow";

/**
 * The `main` ruleset: create or update it with the gatekeeper installation
 * token, and compare what GitHub has against `mainRuleset()` (doctor).
 */

export type GetSecret = (name: string) => Promise<string | null>;
export type GitHubFetch = typeof fetch;

/** Installation token provider for one of our apps, from Vault. Null if that app isn't installed yet. */
export async function appTokenFromVault(kind: AppKind, getSecret: GetSecret, f?: GitHubFetch): Promise<(() => Promise<string>) | null> {
  const [appId, pem, inst] = await Promise.all([
    getSecret(`github.${kind}.app_id`),
    getSecret(`github.${kind}.private_key`),
    getSecret(`github.${kind}.installation_id`),
  ]);
  if (!appId || !pem || !inst) return null;
  const installationId = Number(inst);
  if (!Number.isSafeInteger(installationId) || installationId <= 0) return null;
  return installationTokens({ appId, privateKey: async () => pem, installationId, fetch: f });
}

const RulesetSummarySchema = z.object({ id: z.number().int(), name: z.string() });

async function gh(f: GitHubFetch, token: string, method: string, path: string, body?: unknown): Promise<Response> {
  return f(`https://api.github.com${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function findRulesetId(f: GitHubFetch, token: string, repo: RepoRef, name: string): Promise<number | null> {
  const res = await gh(f, token, "GET", `/repos/${repo.owner}/${repo.name}/rulesets?includes_parents=false&per_page=100`);
  if (!res.ok) throw new RulesetError(`GitHub didn't list the repository's rules (HTTP ${res.status}).`);
  const list = z.array(RulesetSummarySchema).parse(await res.json());
  return list.find((r) => r.name === name)?.id ?? null;
}

export class RulesetError extends Error {}

/** Create the ruleset on the default branch, or update the existing one with the same name. */
export async function applyMainRuleset(args: {
  repo: RepoRef;
  gatekeeperAppId: number;
  token: () => Promise<string>;
  fetch?: GitHubFetch;
}): Promise<{ id: number; action: "created" | "updated" }> {
  const f = args.fetch ?? fetch;
  const token = await args.token();
  const want = mainRuleset(args.gatekeeperAppId);
  const id = await findRulesetId(f, token, args.repo, want.name);
  const path = `/repos/${args.repo.owner}/${args.repo.name}/rulesets${id ? `/${id}` : ""}`;
  const res = await gh(f, token, id ? "PUT" : "POST", path, want);
  if (!res.ok) throw new RulesetError(`GitHub refused to ${id ? "update" : "create"} the protection rules (HTTP ${res.status}).`);
  const saved = RulesetSummarySchema.parse(await res.json());
  return { id: saved.id, action: id ? "updated" : "created" };
}

/** The live ruleset with that name (with its rules), or null when absent. */
export async function fetchMainRuleset(args: { repo: RepoRef; name: string; token: () => Promise<string>; fetch?: GitHubFetch }): Promise<unknown | null> {
  const f = args.fetch ?? fetch;
  const token = await args.token();
  const id = await findRulesetId(f, token, args.repo, args.name);
  if (id === null) return null;
  const res = await gh(f, token, "GET", `/repos/${args.repo.owner}/${args.repo.name}/rulesets/${id}`);
  if (!res.ok) throw new RulesetError(`GitHub didn't return the protection rules (HTTP ${res.status}).`);
  return res.json();
}

/**
 * Differences between the wanted ruleset and what GitHub has. Empty means it
 * matches. Every field we set must be equal; arrays must match exactly (no
 * extra rules, checks, refs or bypass actors). Extra object keys GitHub adds
 * on its own (ids, links, timestamps, defaulted parameters) are ignored.
 */
export function rulesetDrift(want: ReturnType<typeof mainRuleset>, actual: unknown): string[] {
  if (actual === null || typeof actual !== "object") return ["the ruleset is missing"];
  const a = actual as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["name", "target", "enforcement"] as const) {
    if (a[key] !== want[key]) out.push(`${key} is ${JSON.stringify(a[key])}, want ${JSON.stringify(want[key])}`);
  }
  diff("conditions", want.conditions, a.conditions, out);
  diff("bypass_actors", want.bypass_actors, a.bypass_actors ?? [], out);

  const rules = Array.isArray(a.rules) ? (a.rules as Record<string, unknown>[]) : [];
  const wantTypes = want.rules.map((r) => r.type).sort();
  const haveTypes = rules.map((r) => String(r?.type)).sort();
  if (JSON.stringify(wantTypes) !== JSON.stringify(haveTypes)) out.push(`rules are [${haveTypes.join(", ")}], want [${wantTypes.join(", ")}]`);
  for (const w of want.rules) {
    const h = rules.find((r) => r?.type === w.type);
    if (h && "parameters" in w) diff(`rules.${w.type}.parameters`, w.parameters, h.parameters, out);
  }
  return out;
}

function diff(path: string, want: unknown, have: unknown, out: string[]): void {
  if (Array.isArray(want)) {
    if (!Array.isArray(have) || have.length !== want.length) {
      out.push(`${path} is ${JSON.stringify(have)}, want ${JSON.stringify(want)}`);
      return;
    }
    want.forEach((w, i) => diff(`${path}[${i}]`, w, have[i], out));
    return;
  }
  if (want !== null && typeof want === "object") {
    if (have === null || typeof have !== "object" || Array.isArray(have)) {
      out.push(`${path} is missing`);
      return;
    }
    for (const [k, v] of Object.entries(want)) diff(`${path}.${k}`, v, (have as Record<string, unknown>)[k], out);
    return;
  }
  if (want !== have) out.push(`${path} is ${JSON.stringify(have)}, want ${JSON.stringify(want)}`);
}
