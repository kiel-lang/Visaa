import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ConfigFs } from "../lib/agents/load";
import { closeDb } from "../lib/db";
import { TelemetryPayloadSchema } from "../lib/telemetry/schema";
import { configuredLevel, preparePayload, sendTelemetry } from "../lib/telemetry/send";
import { runMigrations } from "../scripts/migrator";
import { pgAvailable, startCluster, type TestCluster } from "./helpers/pg";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");
const DAY = "2026-12-10";

/** In-memory owner config. */
function memFs(files: Record<string, string>): ConfigFs {
  return { list: () => [], read: (p) => files[p] ?? null };
}
const level = (l: string) => memFs({ "visaaa.telemetry.json": JSON.stringify({ version: 1, level: l }) });

describe("configuredLevel", () => {
  it("reads the owner's level and treats missing or invalid config as unset", () => {
    expect(configuredLevel(level("health"))).toBe("health");
    expect(configuredLevel(memFs({}))).toBeUndefined();
    expect(configuredLevel(memFs({ "visaaa.telemetry.json": '{"version":1,"level":"all"}' }))).toBeUndefined();
  });
});

describe("telemetry off does nothing at all", () => {
  it("never touches the database, the log or the network", async () => {
    const saved = process.env.POSTGRES_URL;
    process.env.POSTGRES_URL = "postgres://nobody@127.0.0.1:1/none"; // would fail if used
    const fetchImpl = vi.fn();
    const log = vi.fn();
    try {
      for (const [fs, env] of [
        [memFs({}), {}],
        [level("off"), {}],
        [level("routing"), { DO_NOT_TRACK: "1" }],
        [level("health"), { VISAAA_TELEMETRY: "off" }],
      ] as const) {
        expect(await sendTelemetry({ day: DAY, env: { ...env, VISAAA_TELEMETRY_URL: "https://collector.example/v1" }, fs, fetchImpl, log })).toEqual({
          sent: false,
          reason: "off",
        });
      }
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      process.env.POSTGRES_URL = saved;
    }
  });
});

describe.skipIf(!pgAvailable)("telemetry sender (real Postgres)", () => {
  let cluster: TestCluster;
  let admin: postgres.Sql;
  let installId: string;

  beforeAll(async () => {
    cluster = await startCluster();
    const url = await cluster.createDb("telemetry");
    process.env.POSTGRES_URL = url;
    admin = postgres(url, { max: 2, prepare: false, onnotice: () => {} });
    await runMigrations(postgres(url, { max: 1, prepare: false, onnotice: () => {} }), MIGRATIONS);
  }, 60_000);
  afterAll(async () => {
    await closeDb();
    await admin?.end({ timeout: 2 });
    await cluster?.stop();
  });

  it("reports no installation before setup, without sending", async () => {
    const fetchImpl = vi.fn();
    expect(await preparePayload({ day: DAY, env: {}, fs: level("health") })).toEqual({ status: "no-installation", level: "health" });
    expect(await sendTelemetry({ day: DAY, env: {}, fs: level("health"), fetchImpl, log: () => {} })).toEqual({
      sent: false,
      reason: "no-installation",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("builds the health report from one UTC day of aggregates, and nothing else", async () => {
    [{ install_id: installId }] = await admin`INSERT INTO installation (github_repo) VALUES ('acme/shop') RETURNING install_id`;
    const at = (d: string) => `${d}T12:00:00Z`;
    await admin`
      INSERT INTO agent_runs (agent_id, trigger_kind, dedupe_key, status, error_code, created_at) VALUES
        ('writer', 'chat', 'r1', 'succeeded', NULL, ${at(DAY)}),
        ('writer', 'chat', 'r2', 'failed', 'MODEL_TIMEOUT', ${at(DAY)}),
        ('writer', 'chat', 'r3', 'failed', 'MODEL_TIMEOUT', ${at(DAY)}),
        ('writer', 'schedule', 'r4', 'failed', 'SLACK_RATE_LIMITED', ${at(DAY)}),
        ('writer', 'chat', 'other-day', 'failed', 'OTHER_DAY', ${at("2026-12-11")})`;
    await admin`
      INSERT INTO change_events (kind, lane, actor, at) VALUES
        ('merged', 'auto', 'gatekeeper', ${at(DAY)}),
        ('merged', 'auto', 'gatekeeper', ${at(DAY)}),
        ('approved', 'owner', 'owner', ${at(DAY)}),
        ('rejected', 'owner', 'owner', ${at(DAY)}),
        ('restored', NULL, 'owner', ${at(DAY)}),
        ('merged', 'auto', 'gatekeeper', ${at("2026-12-09")})`;
    await admin`
      INSERT INTO telemetry_daily (day, task, model, calls, failed, input_tokens, output_tokens, usd, p50_ms, approved, rejected, edited, retried) VALUES
        (${DAY}, 'write.brand', 'anthropic/claude-sonnet-5.5', 10, 1, 5000, 900, 0.0213456789, 2100, 4, 1, 2, 0),
        (${DAY}, 'not-a-task', 'openai/gpt-x', 3, 0, 10, 10, 0, NULL, 0, 0, 0, 0),
        ('2026-12-11', 'chat', 'openai/gpt-x', 99, 0, 1, 1, 0, 1, 0, 0, 0, 0)`;

    const packs = memFs({
      "visaaa.telemetry.json": JSON.stringify({ version: 1, level: "health" }),
      "visaaa.packs.json": JSON.stringify({ version: 1, enabled: ["shopify"] }),
    });
    const p = await preparePayload({ day: DAY, env: {}, fs: packs });
    expect(p.status).toBe("ready");
    if (p.status !== "ready") return;
    expect(TelemetryPayloadSchema.parse(p.payload)).toEqual(p.payload);
    expect(p.payload).toEqual({
      level: "health",
      health: {
        schemaVersion: 1,
        installId,
        visaaaVersion: "0.1.0",
        day: DAY,
        packs: ["shopify"],
        doctor: {},
        errors: [
          { code: "MODEL_TIMEOUT", count: 2 },
          { code: "SLACK_RATE_LIMITED", count: 1 },
        ],
        runs: { total: 4, failed: 3 },
        changes: { auto: 2, ownerTap: 1, developer: 0, rejected: 1, restored: 1 },
        models: [
          { task: "write.brand", model: "anthropic/claude-sonnet-5.5", calls: 10, failed: 1, inputTokens: 5000, outputTokens: 900, usd: 0.021346, p50Ms: 2100 },
        ],
      },
    });
  });

  it("adds routing outcomes only at the routing level", async () => {
    const p = await preparePayload({ day: DAY, env: {}, fs: level("routing") });
    expect(p.status === "ready" && p.payload.routing).toEqual([
      { task: "write.brand", model: "anthropic/claude-sonnet-5.5", approved: 4, rejected: 1, edited: 2, retried: 0 },
    ]);
  });

  it("logs the exact payload, and sends only to an https collector URL", async () => {
    const lines: string[] = [];
    const fetchImpl = vi.fn(async () => new Response(null, { status: 202 }));
    const log = (l: string) => lines.push(l);

    expect(await sendTelemetry({ day: DAY, env: {}, fs: level("health"), fetchImpl, log })).toEqual({ sent: false, reason: "no-collector" });
    expect(await sendTelemetry({ day: DAY, env: { VISAAA_TELEMETRY_URL: "http://insecure.example" }, fs: level("health"), fetchImpl, log })).toEqual({
      sent: false,
      reason: "no-collector",
    });
    expect(fetchImpl).not.toHaveBeenCalled();

    lines.length = 0;
    const r = await sendTelemetry({ day: DAY, env: { VISAAA_TELEMETRY_URL: "https://collector.example/v1" }, fs: level("health"), fetchImpl, log });
    expect(r).toEqual({ sent: true, status: 202 });
    const logged = JSON.parse(lines[0].replace(/^\[visaaa\] telemetry payload /, ""));
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://collector.example/v1");
    expect(JSON.parse(init.body as string)).toEqual(logged);
    expect(logged.health.installId).toBe(installId);
    // Nothing that identifies the business: the repo name is in the database but never in the payload.
    expect(JSON.stringify(logged)).not.toMatch(/acme|shop"/);
  });

  it("fails loudly when the collector rejects the payload", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 500 }));
    await expect(
      sendTelemetry({ day: DAY, env: { VISAAA_TELEMETRY_URL: "https://collector.example/v1" }, fs: level("health"), fetchImpl, log: () => {} }),
    ).rejects.toThrow(/HTTP 500/);
  });
});
