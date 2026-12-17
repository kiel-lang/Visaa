import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { assertNotBuildPhase, MigrationError, runMigrations } from "./migrator";

/**
 * `npm run db:migrate`. Uses POSTGRES_URL_NON_POOLING only (never the pooled
 * URL: the advisory lock needs one stable session). Run it in the serialized
 * post-merge release step, never from `next build`.
 */
async function main() {
  assertNotBuildPhase();
  const url = process.env.POSTGRES_URL_NON_POOLING;
  if (!url) throw new Error("POSTGRES_URL_NON_POOLING is not set (the pooled POSTGRES_URL is not used for migrations).");
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");
  const sql = postgres(url, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => {} });
  try {
    const { applied } = await runMigrations(sql, dir, (m) => console.log(`[db:migrate] ${m}`));
    console.log(`[db:migrate] done, ${applied.length} applied`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((e) => {
  // Message only: never print connection strings.
  console.error(`[db:migrate] ${e instanceof MigrationError ? e.code + ": " : ""}${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
