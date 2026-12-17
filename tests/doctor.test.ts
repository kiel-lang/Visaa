import { describe, expect, it } from "vitest";
import { doctorMap, missingEnv, runChecksWith, type DoctorDeps } from "../lib/doctor/checks";
import { HealthReportSchema } from "../lib/telemetry/schema";
import { mainRuleset } from "../lib/setup/github-flow";
import { applyMainRuleset, rulesetDrift } from "../lib/setup/ruleset";

const repo = { owner: "acme-co", name: "ops" };

/** What GitHub returns: our fields plus ids, links and defaulted parameters. */
const live = (mutate: (r: ReturnType<typeof mainRuleset> & Record<string, unknown>) => void = () => {}) => {
  const r = structuredClone(mainRuleset(42)) as ReturnType<typeof mainRuleset> & Record<string, unknown>;
  r.id = 77;
  r.source = "acme-co/ops";
  r.source_type = "Repository";
  r._links = { self: { href: "https://api.github.com/..." } };
  (r.rules[2] as { parameters: Record<string, unknown> }).parameters.allowed_merge_methods = ["merge", "squash", "rebase"];
  mutate(r);
  return r;
};

describe("rulesetDrift", () => {
  it("accepts GitHub's copy of our ruleset (extra read-only fields ignored)", () => {
    expect(rulesetDrift(mainRuleset(42), live())).toEqual([]);
  });

  it.each([
    ["missing", null, /missing/],
    ["disabled", live((r) => ((r as { enforcement: string }).enforcement = "evaluate")), /enforcement/],
    ["bypass actor added", live((r) => ((r as { bypass_actors: unknown[] }).bypass_actors = [{ actor_id: 1, actor_type: "OrganizationAdmin", bypass_mode: "always" }])), /bypass_actors/],
    ["rule removed", live((r) => (r.rules = r.rules.filter((x) => x.type !== "non_fast_forward"))), /rules are/],
    [
      "status check from another app",
      live((r) => {
        const rsc = r.rules.find((x) => x.type === "required_status_checks") as { parameters: { required_status_checks: { integration_id: number }[] } };
        rsc.parameters.required_status_checks[0]!.integration_id = 999;
      }),
      /integration_id/,
    ],
    [
      "extra status check",
      live((r) => {
        const rsc = r.rules.find((x) => x.type === "required_status_checks") as { parameters: { required_status_checks: unknown[] } };
        rsc.parameters.required_status_checks.push({ context: "ci" });
      }),
      /required_status_checks/,
    ],
    ["other branch", live((r) => (r.conditions.ref_name.include = ["refs/heads/dev"])), /conditions/],
    [
      "stale reviews kept",
      live((r) => {
        const pr = r.rules.find((x) => x.type === "pull_request") as { parameters: { dismiss_stale_reviews_on_push: boolean } };
        pr.parameters.dismiss_stale_reviews_on_push = false;
      }),
      /dismiss_stale_reviews_on_push/,
    ],
  ])("fails on drift: %s", (_name, actual, re) => {
    const d = rulesetDrift(mainRuleset(42), actual);
    expect(d.length).toBeGreaterThan(0);
    expect(d.join("; ")).toMatch(re);
  });
});

function fakeDeps(over: Partial<DoctorDeps> & { routes?: Record<string, () => Response> } = {}): DoctorDeps {
  const secrets: Record<string, string> = { "github.gatekeeper.app_id": "42" };
  const routes = over.routes ?? {};
  return {
    env: { POSTGRES_URL: "x", POSTGRES_URL_NON_POOLING: "x", AI_GATEWAY_API_KEY: "k" },
    repo,
    getSecret: async (n) => secrets[n] ?? null,
    appToken: async () => async () => "it",
    dbPing: async () => {},
    pendingMigrations: async () => [],
    inngestPing: async () => {},
    gatewayAuthCheck: async () => {},
    fetch: (async (url: string) => {
      const key = Object.keys(routes).find((r) => url.includes(r));
      if (!key) throw new Error(`unexpected fetch ${url}`);
      return routes[key]!();
    }) as typeof fetch,
    ...over,
  };
}

const githubRoutes = (ruleset: unknown) => ({
  "/rulesets?": () => Response.json([{ id: 77, name: "visaaa-change-control" }]),
  "/rulesets/77": () => Response.json(ruleset),
  "/installation/repositories": () => Response.json({ repositories: [{ full_name: "acme-co/ops" }] }),
  "ai-gateway.vercel.sh": () => Response.json({ data: [] }),
});

describe("runDoctor checks", () => {
  it("passes when everything matches; slack is skipped when not set up", async () => {
    const r = await runChecksWith(fakeDeps({ routes: githubRoutes(live()) }));
    expect(r.checks.filter((c) => c.status === "fail")).toEqual([]);
    expect(r.ok).toBe(true);
    const map = doctorMap(r);
    expect(map["ruleset-matches"]).toBe("ok");
    expect(map.slack).toBe("skip");
    expect(Object.keys(map).sort()).toEqual(
      ["database", "env", "gateway", "github-agent-installed", "github-gatekeeper-installed", "inngest-reachable", "migrations-current", "ruleset-matches", "slack", "vault"].sort(),
    );
  });

  it("passes the gateway on OIDC alone: no credential in env, the authenticated call succeeds", async () => {
    const calls: string[] = [];
    const r = await runChecksWith(
      fakeDeps({ env: { POSTGRES_URL: "x", POSTGRES_URL_NON_POOLING: "x" }, gatewayAuthCheck: async () => void calls.push("credits") }),
      ["gateway"],
    );
    expect(r.checks[0]).toMatchObject({ status: "ok" });
    expect(calls).toEqual(["credits"]);
  });

  it("fails the gateway with a fix when the authenticated call is refused, even with a key in env", async () => {
    const r = await runChecksWith(
      fakeDeps({ gatewayAuthCheck: async () => Promise.reject(new Error("Unauthenticated request to AI Gateway.\nmore detail")) }),
      ["gateway"],
    );
    expect(r.checks[0]!.status).toBe("fail");
    expect(r.checks[0]!.detail).toContain("Unauthenticated request to AI Gateway.");
    expect(r.checks[0]!.detail).not.toContain("more detail");
    expect(r.checks[0]!.detail).toMatch(/AI_GATEWAY_API_KEY/);
  });

  it("fails ruleset-matches on drift", async () => {
    const drifted = live((r) => ((r as { enforcement: string }).enforcement = "disabled"));
    const r = await runChecksWith(fakeDeps({ routes: githubRoutes(drifted) }), ["ruleset-matches"]);
    expect(r.ok).toBe(false);
    expect(r.checks[0]!.detail).toMatch(/enforcement/);
  });

  it("fails ruleset-matches when the ruleset is gone", async () => {
    const r = await runChecksWith(fakeDeps({ routes: { "/rulesets?": () => Response.json([]) } }), ["ruleset-matches"]);
    expect(r.checks[0]).toMatchObject({ status: "fail", detail: expect.stringMatching(/missing/) });
  });

  it("isolates a throwing check and reports pending migrations", async () => {
    const r = await runChecksWith(
      fakeDeps({ dbPing: async () => Promise.reject(new Error("connection refused")), pendingMigrations: async () => ["0003_setup.sql"] }),
      ["database", "migrations-current", "env"],
    );
    expect(r.checks.map((c) => c.status)).toEqual(["fail", "fail", "ok"]);
    expect(r.checks[1]!.detail).toContain("0003_setup.sql");
  });

  it("names missing settings without reading values", () => {
    expect(missingEnv({ VERCEL_ENV: "production", POSTGRES_URL: "secret-value" })).toEqual([
      "POSTGRES_URL_NON_POOLING",
      "INNGEST_EVENT_KEY",
      "INNGEST_SIGNING_KEY",
      "VERCEL_GIT_REPO_OWNER",
      "VERCEL_GIT_REPO_SLUG",
    ]);
  });

  it("produces a map the telemetry schema accepts", async () => {
    const r = await runChecksWith(fakeDeps({ routes: githubRoutes(live()) }));
    const report = {
      schemaVersion: 1,
      installId: "6f1c1b7e-8a4e-4c5b-9d63-1f2a3b4c5d6e",
      visaaaVersion: "0.1.0",
      day: "2026-12-01",
      packs: [],
      doctor: doctorMap(r),
      errors: [],
      runs: { total: 0, failed: 0 },
      changes: { auto: 0, ownerTap: 0, developer: 0, rejected: 0, restored: 0 },
      models: [],
    };
    expect(HealthReportSchema.safeParse(report).success).toBe(true);
  });
});

describe("applyMainRuleset", () => {
  const calls: { method: string; url: string; body?: string }[] = [];
  const f = (existing: { id: number; name: string }[]) =>
    (async (url: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url, body: init?.body as string | undefined });
      if ((init?.method ?? "GET") === "GET") return Response.json(existing);
      return Response.json({ id: 77, name: "visaaa-change-control" });
    }) as typeof fetch;

  it("creates the ruleset when absent", async () => {
    calls.length = 0;
    expect(await applyMainRuleset({ repo, gatekeeperAppId: 42, token: async () => "t", fetch: f([]) })).toEqual({ id: 77, action: "created" });
    expect(calls[1]).toMatchObject({ method: "POST", url: "https://api.github.com/repos/acme-co/ops/rulesets" });
    expect(JSON.parse(calls[1]!.body!)).toEqual(mainRuleset(42));
  });

  it("updates the same-named ruleset", async () => {
    calls.length = 0;
    const out = await applyMainRuleset({ repo, gatekeeperAppId: 42, token: async () => "t", fetch: f([{ id: 5, name: "other" }, { id: 77, name: "visaaa-change-control" }]) });
    expect(out.action).toBe("updated");
    expect(calls[1]).toMatchObject({ method: "PUT", url: "https://api.github.com/repos/acme-co/ops/rulesets/77" });
  });
});
