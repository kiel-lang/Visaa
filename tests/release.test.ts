import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { pendingMigrations } from "../lib/release/migrations";
import { releaseMigrate } from "../lib/release/migrate";
import { pgAvailable, startCluster, type TestCluster } from "./helpers/pg";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");

describe("release.migrate guard", () => {
  it.each([["preview"], ["development"], [undefined]])("refuses on VERCEL_ENV=%s without touching the database", async (env) => {
    const connect = vi.fn();
    const r = await releaseMigrate({ env: { VERCEL_ENV: env, POSTGRES_URL_NON_POOLING: "postgres://x" }, connect }, { source: "event" });
    expect(r).toEqual({ status: "refused", reason: "not-production" });
    expect(connect).not.toHaveBeenCalled();
  });

  it("refuses during next build even on production", async () => {
    const connect = vi.fn();
    await expect(
      releaseMigrate({ env: { VERCEL_ENV: "production", NEXT_PHASE: "phase-production-build", POSTGRES_URL_NON_POOLING: "postgres://x" }, connect }, { source: "cron" }),
    ).rejects.toThrow(/never run during/);
    expect(connect).not.toHaveBeenCalled();
  });
});

describe.skipIf(!pgAvailable)("release.migrate on production (real Postgres)", () => {
  let cluster: TestCluster;
  let url: string;
  beforeAll(async () => {
    cluster = await startCluster();
    url = await cluster.createDb("rel");
  }, 60_000);
  afterAll(async () => cluster?.stop());

  it("applies pending migrations once, records a change event, then does nothing", async () => {
    const env = { VERCEL_ENV: "production", POSTGRES_URL_NON_POOLING: url };
    const connect = (u: string) => postgres(u, { max: 1, prepare: false, onnotice: () => {} });

    const probe = connect(url);
    expect((await pendingMigrations(probe, MIGRATIONS)).length).toBeGreaterThan(0);

    const first = await releaseMigrate({ env, connect, dir: MIGRATIONS }, { source: "event", actor: "owner:dana" });
    expect(first.status).toBe("applied");
    expect(await pendingMigrations(probe, MIGRATIONS)).toEqual([]);
    const events = await probe`SELECT kind, actor, detail FROM change_events WHERE kind = 'released'`;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: "owner:dana", detail: { trigger: "event" } });

    const second = await releaseMigrate({ env, connect, dir: MIGRATIONS }, { source: "cron" });
    expect(second).toEqual({ status: "up-to-date" });
    expect(await probe`SELECT 1 FROM change_events WHERE kind = 'released'`).toHaveLength(1);
    await probe.end();
  });
});
