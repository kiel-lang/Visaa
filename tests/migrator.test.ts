import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertNotBuildPhase,
  MigrationError,
  planMigrations,
  runMigrations,
  sha256,
  type MigrationFile,
} from "../scripts/migrator";
import { pgAvailable, startCluster, type TestCluster } from "./helpers/pg";

const file = (name: string, sql: string): MigrationFile => ({ name, sql, sha256: sha256(sql) });

describe("planMigrations (pure)", () => {
  it("returns only unapplied files, in order", () => {
    const a = file("0001_a.sql", "select 1");
    const b = file("0002_b.sql", "select 2");
    expect(planMigrations([a, b], [{ name: a.name, sha256: a.sha256 }])).toEqual([b]);
  });

  it("refuses when an applied file's hash changed", () => {
    const a = file("0001_a.sql", "select 1");
    const edited = file("0001_a.sql", "select 1 -- edited");
    expect(() => planMigrations([edited], [{ name: a.name, sha256: a.sha256 }])).toThrow(MigrationError);
    try {
      planMigrations([edited], [{ name: a.name, sha256: a.sha256 }]);
    } catch (e) {
      expect((e as MigrationError).code).toBe("HASH_MISMATCH");
    }
  });

  it("refuses when an applied file is missing or a new file sorts before an applied one", () => {
    const a = file("0001_a.sql", "select 1");
    const c = file("0003_c.sql", "select 3");
    const b = file("0002_b.sql", "select 2");
    expect(() => planMigrations([], [{ name: a.name, sha256: a.sha256 }])).toThrow(/no longer on disk/);
    expect(() => planMigrations([a, b, c], [a, c].map(({ name, sha256 }) => ({ name, sha256 })))).toThrow(/sorts before/);
  });
});

describe("assertNotBuildPhase", () => {
  it("throws during next build and npm build lifecycles", () => {
    expect(() => assertNotBuildPhase({ NEXT_PHASE: "phase-production-build" })).toThrow(/never run during/);
    expect(() => assertNotBuildPhase({ npm_lifecycle_event: "build" })).toThrow(MigrationError);
    expect(() => assertNotBuildPhase({ npm_lifecycle_event: "postbuild" })).toThrow(MigrationError);
    expect(() => assertNotBuildPhase({ npm_lifecycle_event: "db:migrate" })).not.toThrow();
    expect(() => assertNotBuildPhase({})).not.toThrow();
  });
});

describe.skipIf(!pgAvailable)("runMigrations (real Postgres)", () => {
  let cluster: TestCluster;
  let dir: string;
  let n = 0;
  const open = async (setup?: string) => {
    const url = await cluster.createDb(`mig${n++}`, setup);
    return postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  };

  beforeAll(async () => {
    cluster = await startCluster();
    dir = await mkdtemp(path.join(os.tmpdir(), "visaaa-mig-"));
  }, 60_000);
  afterAll(async () => {
    await cluster?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("applies in order, records hashes, and is idempotent", async () => {
    const d = await mkdtemp(path.join(dir, "a-"));
    await writeFile(path.join(d, "0001_one.sql"), "CREATE TABLE one (id int);");
    await writeFile(path.join(d, "0002_two.sql"), "CREATE TABLE two (id int);");
    const sql = await open();
    expect((await runMigrations(sql, d)).applied).toEqual(["0001_one.sql", "0002_two.sql"]);
    const rows = await sql`SELECT name, sha256 FROM schema_migrations ORDER BY name`;
    expect(rows.map((r) => r.name)).toEqual(["0001_one.sql", "0002_two.sql"]);
    expect(rows[0].sha256).toBe(sha256("CREATE TABLE one (id int);"));
    expect((await runMigrations(sql, d)).applied).toEqual([]);
    await sql.end();
  });

  it("refuses to run when an applied file was edited, and applies nothing else", async () => {
    const d = await mkdtemp(path.join(dir, "b-"));
    await writeFile(path.join(d, "0001_one.sql"), "CREATE TABLE one (id int);");
    const sql = await open();
    await runMigrations(sql, d);
    await writeFile(path.join(d, "0001_one.sql"), "CREATE TABLE one (id int, extra int);");
    await writeFile(path.join(d, "0002_two.sql"), "CREATE TABLE two (id int);");
    await expect(runMigrations(sql, d)).rejects.toMatchObject({ code: "HASH_MISMATCH" });
    const [{ exists }] = await sql`SELECT to_regclass('two') IS NOT NULL AS exists`;
    expect(exists).toBe(false);
    await sql.end();
  });

  it("rolls back a failing migration and does not record it", async () => {
    const d = await mkdtemp(path.join(dir, "c-"));
    await writeFile(path.join(d, "0001_bad.sql"), "CREATE TABLE half (id int); SELECT 1/0;");
    const sql = await open();
    await expect(runMigrations(sql, d)).rejects.toThrow(/division by zero/);
    const [{ exists }] = await sql`SELECT to_regclass('half') IS NOT NULL AS exists`;
    expect(exists).toBe(false);
    expect(await sql`SELECT 1 FROM schema_migrations`).toHaveLength(0);
    await sql.end();
  });

  it("serializes concurrent runners with the advisory lock", async () => {
    const d = await mkdtemp(path.join(dir, "d-"));
    await writeFile(path.join(d, "0001_slow.sql"), "SELECT pg_sleep(0.5); CREATE TABLE slow (id int);");
    const url = await cluster.createDb(`mig${n++}`);
    const c1 = postgres(url, { max: 1, prepare: false });
    const c2 = postgres(url, { max: 1, prepare: false });
    const [r1, r2] = await Promise.all([runMigrations(c1, d), runMigrations(c2, d)]);
    expect([r1.applied.length, r2.applied.length].sort()).toEqual([0, 1]);
    await Promise.all([c1.end(), c2.end()]);
  });
});
