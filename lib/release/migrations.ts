import path from "node:path";
import type postgres from "postgres";
import { planMigrations, readMigrationFiles, type AppliedMigration } from "../../scripts/migrator";

/** Where the deployed migration files live (traced into the bundle by next.config.ts). */
export function migrationsDir(): string {
  return path.join(process.cwd(), "supabase", "migrations");
}

/**
 * Names of migrations on disk that the database hasn't applied yet. Throws
 * (MigrationError) when the ledger and the files disagree, like the runner.
 * Read-only: takes no lock and creates nothing.
 */
export async function pendingMigrations(sql: postgres.Sql, dir = migrationsDir()): Promise<string[]> {
  const files = await readMigrationFiles(dir);
  const [{ t }] = await sql<{ t: string | null }[]>`SELECT to_regclass('public.schema_migrations')::text AS t`;
  const applied = t ? await sql<AppliedMigration[]>`SELECT name, sha256 FROM schema_migrations ORDER BY name` : [];
  return planMigrations(files, applied).map((f) => f.name);
}
