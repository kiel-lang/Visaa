import { z } from "zod";
import { mainRuleset, type AppKind, type RepoRef } from "../setup/github-flow";
import { fetchMainRuleset, rulesetDrift, type GetSecret } from "../setup/ruleset";

/**
 * Doctor: named health checks for an install. Each check reports ok or not
 * with a plain-language detail, never a secret value. Optional checks
 * (Slack) are "skip" when not set up.
 */

export const DOCTOR_CHECKS = [
  "env",
  "database",
  "migrations-current",
  "vault",
  "inngest-reachable",
  "gateway",
  "github-gatekeeper-installed",
  "github-agent-installed",
  "ruleset-matches",
  "slack",
] as const;
export type DoctorCheckId = (typeof DOCTOR_CHECKS)[number];

export type DoctorStatus = "ok" | "fail" | "skip";
export type DoctorCheck = { id: DoctorCheckId; label: string; status: DoctorStatus; detail: string };
export type DoctorReport = { ok: boolean; checks: DoctorCheck[] };

export type DoctorDeps = {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  repo: RepoRef | null;
  getSecret: GetSecret;
  /** Installation token provider for an app, or null if not installed. */
  appToken: (kind: AppKind) => Promise<(() => Promise<string>) | null>;
  dbPing: () => Promise<void>;
  pendingMigrations: () => Promise<string[]>;
  inngestPing: () => Promise<void>;
  /**
   * Make one authenticated, free gateway call (the credit balance). On Vercel the
   * OIDC token arrives per request, not in process.env, so presence checks miss it.
   */
  gatewayAuthCheck: () => Promise<void>;
};

const LABELS: Record<DoctorCheckId, string> = {
  env: "Settings",
  database: "Database",
  "migrations-current": "Database updates",
  vault: "Secret storage",
  "inngest-reachable": "Background jobs",
  gateway: "AI models",
  "github-gatekeeper-installed": "Gatekeeper app on GitHub",
  "github-agent-installed": "Agent app on GitHub",
  "ruleset-matches": "Protection on main",
  slack: "Slack (optional)",
};

const err = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/** Names of required settings that are missing. Values are never read out. */
export function missingEnv(env: Record<string, string | undefined>): string[] {
  const need = ["POSTGRES_URL", "POSTGRES_URL_NON_POOLING"];
  if (env.VERCEL_ENV === "production") need.push("INNGEST_EVENT_KEY", "INNGEST_SIGNING_KEY", "VERCEL_GIT_REPO_OWNER", "VERCEL_GIT_REPO_SLUG");
  return need.filter((n) => !env[n]);
}

type Run = () => Promise<{ status: DoctorStatus; detail: string }>;

function checksFor(d: DoctorDeps): Record<DoctorCheckId, Run> {
  const appInstalled = (kind: AppKind): Run => async () => {
    if (!d.repo) return { status: "fail", detail: "This deployment isn't connected to a GitHub repository." };
    const token = await d.appToken(kind);
    if (!token) return { status: "fail", detail: `The ${kind} app isn't installed yet.` };
    const res = await d.fetch("https://api.github.com/installation/repositories?per_page=100", {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${await token()}`, "x-github-api-version": "2022-11-28" },
    });
    if (!res.ok) return { status: "fail", detail: `GitHub answered HTTP ${res.status}.` };
    const { repositories } = z.object({ repositories: z.array(z.object({ full_name: z.string() })) }).parse(await res.json());
    const full = `${d.repo.owner}/${d.repo.name}`.toLowerCase();
    if (!repositories.some((r) => r.full_name.toLowerCase() === full)) return { status: "fail", detail: `The ${kind} app can't see ${full}.` };
    return { status: "ok", detail: `Installed on ${full}.` };
  };

  return {
    env: async () => {
      const missing = missingEnv(d.env);
      return missing.length ? { status: "fail", detail: `Missing: ${missing.join(", ")}` } : { status: "ok", detail: "All required settings are present." };
    },
    database: async () => {
      await d.dbPing();
      return { status: "ok", detail: "Connected." };
    },
    "migrations-current": async () => {
      const pending = await d.pendingMigrations();
      return pending.length ? { status: "fail", detail: `${pending.length} update(s) waiting: ${pending.join(", ")}` } : { status: "ok", detail: "Up to date." };
    },
    vault: async () => {
      await d.getSecret("github.gatekeeper.app_id");
      return { status: "ok", detail: "Readable." };
    },
    "inngest-reachable": async () => {
      await d.inngestPing();
      return { status: "ok", detail: "Accepted a test event." };
    },
    gateway: async () => {
      try {
        await d.gatewayAuthCheck();
        return { status: "ok", detail: "Connected and signed in." };
      } catch (e) {
        const why = e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : "unknown error";
        return {
          status: "fail",
          detail: `The AI Gateway didn't accept this deployment's credentials (${why}). In Vercel, open AI Gateway once to turn it on, or add an AI_GATEWAY_API_KEY setting and redeploy.`,
        };
      }
    },
    "github-gatekeeper-installed": appInstalled("gatekeeper"),
    "github-agent-installed": appInstalled("agent"),
    "ruleset-matches": async () => {
      if (!d.repo) return { status: "fail", detail: "This deployment isn't connected to a GitHub repository." };
      const [token, appId] = await Promise.all([d.appToken("gatekeeper"), d.getSecret("github.gatekeeper.app_id")]);
      if (!token || !appId) return { status: "fail", detail: "The gatekeeper app isn't installed yet." };
      const want = mainRuleset(Number(appId));
      const have = await fetchMainRuleset({ repo: d.repo, name: want.name, token, fetch: d.fetch });
      const drift = rulesetDrift(want, have);
      return drift.length ? { status: "fail", detail: `The rules on main changed: ${drift.slice(0, 5).join("; ")}` } : { status: "ok", detail: "Matches." };
    },
    slack: async () => {
      const token = await d.getSecret("slack.bot_token");
      if (!token) return { status: "skip", detail: "Not set up (optional)." };
      const res = await d.fetch("https://slack.com/api/auth.test", { method: "POST", headers: { authorization: `Bearer ${token}` } });
      const body = z.object({ ok: z.boolean(), error: z.string().optional() }).safeParse(await res.json().catch(() => null));
      if (!res.ok || !body.success || !body.data.ok) return { status: "fail", detail: `Slack refused the bot token${body.success && body.data.error ? ` (${body.data.error})` : ""}.` };
      return { status: "ok", detail: "Connected." };
    },
  };
}

/** Run the named checks (all by default), each isolated from the others' failures. */
export async function runChecksWith(d: DoctorDeps, only: readonly DoctorCheckId[] = DOCTOR_CHECKS): Promise<DoctorReport> {
  const all = checksFor(d);
  const checks = await Promise.all(
    only.map(async (id): Promise<DoctorCheck> => {
      try {
        return { id, label: LABELS[id], ...(await all[id]()) };
      } catch (e) {
        return { id, label: LABELS[id], status: "fail", detail: err(e) };
      }
    }),
  );
  return { ok: checks.every((c) => c.status !== "fail"), checks };
}

/** The `doctor` map for the telemetry health report. */
export function doctorMap(report: DoctorReport): Record<string, DoctorStatus> {
  return Object.fromEntries(report.checks.map((c) => [c.id, c.status]));
}
