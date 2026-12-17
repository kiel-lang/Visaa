import postgres from "postgres";
import { assertNotBuildPhase, runMigrations } from "../../scripts/migrator";
import { migrationsDir, pendingMigrations } from "./migrations";

/**
 * The migration release step. Runs only on the production deployment
 * (VERCEL_ENV === "production"), never on Preview and never in `next build`.
 * Applies pending migrations with scripts/migrator.ts under its advisory lock
 * on a direct, single-connection client, then appends a `released` change
 * event. With nothing pending it does nothing at all.
 */

export const RELEASE_EVENT = "visaaa/release.migrate";

export type ReleaseResult =
  | { status: "refused"; reason: "not-production" }
  | { status: "up-to-date" }
  | { status: "applied"; applied: string[] };

export type ReleaseDeps = {
  env?: Record<string, string | undefined>;
  connect?: (url: string) => postgres.Sql;
  dir?: string;
  log?: (msg: string) => void;
};

export async function releaseMigrate(deps: ReleaseDeps, trigger: { source: "event" | "cron"; actor?: string }): Promise<ReleaseResult> {
  const env = deps.env ?? process.env;
  if (env.VERCEL_ENV !== "production") return { status: "refused", reason: "not-production" };
  assertNotBuildPhase(env);
  const url = env.POSTGRES_URL_NON_POOLING;
  if (!url) throw new Error("POSTGRES_URL_NON_POOLING is not set (migrations need a direct connection).");

  const dir = deps.dir ?? migrationsDir();
  const sql = (deps.connect ?? defaultConnect)(url);
  try {
    if ((await pendingMigrations(sql, dir)).length === 0) return { status: "up-to-date" };
    const { applied } = await runMigrations(sql, dir, deps.log);
    if (applied.length === 0) return { status: "up-to-date" }; // another runner got there first
    const actor = (trigger.actor ?? `release:${trigger.source}`).slice(0, 128);
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL ROLE visaaa_control");
      await tx`
        INSERT INTO change_events (kind, actor, detail)
        VALUES ('released', ${actor}, ${tx.json({ migrations: applied, trigger: trigger.source })})`;
    });
    return { status: "applied", applied };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function defaultConnect(url: string): postgres.Sql {
  return postgres(url, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => {} });
}
