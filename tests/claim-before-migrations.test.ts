import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb } from "../lib/db";
import { isClaimed } from "../lib/db/owners";
import { pgAvailable, startCluster, type TestCluster } from "./helpers/pg";

// A fresh install: Supabase's database before step 2 has run, so neither the
// VISAAA roles nor its tables exist. Its own cluster, because roles are
// cluster-wide and other test files create them.
describe.skipIf(!pgAvailable)("isClaimed before the first database update (real Postgres)", () => {
  let cluster: TestCluster;

  beforeAll(async () => {
    cluster = await startCluster();
    await closeDb();
    process.env.POSTGRES_URL = await cluster.createDb("fresh");
  }, 60_000);
  afterAll(async () => {
    await closeDb();
    await cluster?.stop();
  });

  it("is unclaimed, not an error, when the roles and tables don't exist yet", async () => {
    await expect(isClaimed()).resolves.toBe(false);
  });
});
