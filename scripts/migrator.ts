import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type postgres from "postgres";

/**
 * Migration runner core. Applies supabase/migrations/NNNN_name.sql in order,
 * serialized by a session-level advisory lock, and records each file with its
 * sha256 in `schema_migrations`. An already-applied file whose hash changed
 * (or that disappeared, or that sorts before an applied one) is a hard refusal:
 * fix forward with a new migration, never edit history.
 *
 * Needs a direct (non-pooled) connection with ONE connection: the advisory
 * lock is session state, which a transaction-mode pooler would not preserve.
 */

export const LOCK_KEY = "visaaa:migrations";
const FILE_RE = /^\d{4}_[a-z0-9_]+\.sql$/;

export class MigrationError extends Error {
  constructor(
    public code: "HASH_MISMATCH" | "MISSING_FILE" | "OUT_OF_ORDER" | "BAD_FILENAME" | "BUILD_PHASE",
    message: string,
  ) {
    super(message);
    this.name = "MigrationError";
  }
}

export type MigrationFile = { name: string; sha256: string; sql: string };
export type AppliedMigration = { name: string; sha256: string };

export const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

/** Refuse to run inside `next build` (or any npm build lifecycle). */
export function assertNotBuildPhase(env: Record<string, string | undefined> = process.env): void {
  const ev = env.npm_lifecycle_event ?? "";
  if (env.NEXT_PHASE === "phase-production-build" || /^(pre|post)?build$/.test(ev)) {
    throw new MigrationError("BUILD_PHASE", "Migrations never run during `next build`; use `npm run db:migrate` in the release step.");
  }
}

export async function readMigrationFiles(dir: string): Promise<MigrationFile[]> {
  const entries = (await readdir(dir)).filter((n) => !n.startsWith("."));
  const bad = entries.filter((n) => !FILE_RE.test(n));
  if (bad.length) throw new MigrationError("BAD_FILENAME", `Unexpected file in migrations dir (want NNNN_name.sql): ${bad.join(", ")}`);
  const names = entries.sort();
  return Promise.all(
    names.map(async (name) => {
      const buf = await readFile(path.join(dir, name));
      return { name, sha256: sha256(buf), sql: buf.toString("utf8") };
    }),
  );
}

/**
 * Pure check of the ledger against the files on disk. Returns the pending files.
 * Throws MigrationError on a changed hash, a missing applied file, or a new
 * file that sorts before an applied one.
 */
export function planMigrations(files: MigrationFile[], applied: AppliedMigration[]): MigrationFile[] {
  const byName = new Map(files.map((f) => [f.name, f]));
  for (const a of applied) {
    const f = byName.get(a.name);
    if (!f) throw new MigrationError("MISSING_FILE", `Applied migration ${a.name} is no longer on disk.`);
    if (f.sha256 !== a.sha256) {
      throw new MigrationError(
        "HASH_MISMATCH",
        `Applied migration ${a.name} was modified (ledger ${a.sha256.slice(0, 12)}, file ${f.sha256.slice(0, 12)}). Refusing to run. Add a new migration instead of editing an applied one.`,
      );
    }
  }
  const appliedNames = new Set(applied.map((a) => a.name));
  const pending = files.filter((f) => !appliedNames.has(f.name));
  const lastApplied = applied.map((a) => a.name).sort().at(-1);
  const early = pending.find((f) => lastApplied !== undefined && f.name < lastApplied);
  if (early) throw new MigrationError("OUT_OF_ORDER", `Pending migration ${early.name} sorts before applied ${lastApplied}.`);
  return pending;
}

/** Apply pending migrations. `sql` must be a single-connection client (max: 1). */
export async function runMigrations(
  sql: postgres.Sql,
  dir: string,
  log: (msg: string) => void = () => {},
): Promise<{ applied: string[] }> {
  assertNotBuildPhase();
  const files = await readMigrationFiles(dir);
  await sql`SELECT pg_advisory_lock(hashtextextended(${LOCK_KEY}, 0))`;
  try {
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        sha256     text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        applied_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON schema_migrations FROM PUBLIC;
      COMMENT ON TABLE schema_migrations IS 'Applied migrations with the sha256 of each file; a changed hash blocks the runner.'`);
    const applied = await sql<AppliedMigration[]>`SELECT name, sha256 FROM schema_migrations ORDER BY name`;
    const pending = planMigrations(files, applied);
    const done: string[] = [];
    for (const f of pending) {
      log(`applying ${f.name}`);
      await sql.begin(async (tx) => {
        await tx.unsafe(f.sql);
        await tx`INSERT INTO schema_migrations (name, sha256) VALUES (${f.name}, ${f.sha256})`;
      });
      done.push(f.name);
    }
    if (done.length === 0) log("up to date");
    return { applied: done };
  } finally {
    await sql`SELECT pg_advisory_unlock(hashtextextended(${LOCK_KEY}, 0))`.catch(() => {});
  }
}
