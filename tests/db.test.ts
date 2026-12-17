import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appendChangeEvent,
  claimRun,
  closeDb,
  consumeApproval,
  enqueueOutbox,
  isPaused,
  releaseSpend,
  reserveSpend,
  settleSpend,
  withRole,
  type ApprovalBinding,
} from "../lib/db";
import { runMigrations } from "../scripts/migrator";
import { pgAvailable, startCluster, type TestCluster } from "./helpers/pg";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");
const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const BINDING: ApprovalBinding = {
  repo: "acme/shop",
  pr: 7,
  headSha: SHA_A,
  baseSha: SHA_B,
  policyVersion: "p1",
  cardDigest: hex("card"),
};

describe.skipIf(!pgAvailable)("database layer (real Postgres)", () => {
  let cluster: TestCluster;
  let url: string;
  let admin: postgres.Sql; // connection user (table owner, like Supabase's postgres user)
  let seq = 0;

  const insertApproval = async (opts: { token?: string; binding?: ApprovalBinding; ttl?: string } = {}) => {
    const token = opts.token ?? `tok-${seq++}`;
    const b = opts.binding ?? BINDING;
    await admin`
      INSERT INTO approvals (token_hash, repo, pr, head_sha, base_sha, policy_version, card_digest, created_at, expires_at)
      VALUES (${hex(token)}, ${b.repo}, ${b.pr}, ${b.headSha}, ${b.baseSha}, ${b.policyVersion}, ${b.cardDigest},
              now() - interval '1 hour', now() + ${opts.ttl ?? "1 hour"}::interval)`;
    return hex(token);
  };
  /** The statement is run as `role` (SET LOCAL ROLE) and must fail. */
  const denied = (role: "visaaa_runtime" | "visaaa_control", q: string) =>
    expect(withRole(role, (tx) => tx.unsafe(q))).rejects.toThrow(/permission denied|row-level security/);

  beforeAll(async () => {
    cluster = await startCluster();
    url = await cluster.createDb("app");
    process.env.POSTGRES_URL = url;
    admin = postgres(url, { max: 4, prepare: false, onnotice: () => {} });
    await runMigrations(postgres(url, { max: 1, prepare: false, onnotice: () => {} }), MIGRATIONS);
  }, 60_000);
  afterAll(async () => {
    await closeDb();
    await admin?.end({ timeout: 2 });
    await cluster?.stop();
  });

  describe("constraints", () => {
    it("installation is a single immutable-id row", async () => {
      await admin`INSERT INTO installation (github_repo) VALUES ('acme/shop')`;
      await expect(admin`INSERT INTO installation (id) VALUES (2)`).rejects.toThrow(/installation_single_row/);
      await expect(admin`INSERT INTO installation (id) VALUES (1)`).rejects.toThrow(/duplicate key/);
      await expect(admin`DELETE FROM installation`).rejects.toThrow(/cannot be deleted/);
      await expect(admin`UPDATE installation SET install_id = gen_random_uuid()`).rejects.toThrow(/immutable/);
      await admin`UPDATE installation SET setup_state = 'complete'`;
    });

    it("agent_runs.dedupe_key and outbox.dedupe_key are unique", async () => {
      const ins = () => admin`INSERT INTO agent_runs (agent_id, trigger_kind, dedupe_key) VALUES ('a1', 'chat', 'dup-1')`;
      await ins();
      await expect(ins()).rejects.toThrow(/agent_runs_dedupe_key_key/);
      const ob = () => admin`INSERT INTO outbox (dedupe_key, channel, kind, payload) VALUES ('ob-dup', 'slack', 'post', '{}')`;
      await ob();
      await expect(ob()).rejects.toThrow(/outbox_dedupe_key_key/);
    });

    it("approvals: unique token hash, hash format, expiry after creation", async () => {
      const h = await insertApproval();
      await expect(
        admin`INSERT INTO approvals (token_hash, repo, pr, head_sha, base_sha, policy_version, card_digest, expires_at)
              VALUES (${h}, 'acme/shop', 1, ${SHA_A}, ${SHA_B}, 'p', ${hex("c")}, now() + interval '1 hour')`,
      ).rejects.toThrow(/approvals_token_hash_key/);
      await expect(
        admin`INSERT INTO approvals (token_hash, repo, pr, head_sha, base_sha, policy_version, card_digest, expires_at)
              VALUES ('plaintext-token', 'acme/shop', 1, ${SHA_A}, ${SHA_B}, 'p', ${hex("c")}, now() + interval '1 hour')`,
      ).rejects.toThrow(/approvals_token_hash_format/);
      await expect(
        admin`INSERT INTO approvals (token_hash, repo, pr, head_sha, base_sha, policy_version, card_digest, expires_at)
              VALUES (${hex("x")}, 'acme/shop', 1, ${SHA_A}, ${SHA_B}, 'p', ${hex("c")}, now() - interval '1 day')`,
      ).rejects.toThrow(/approvals_expiry/);
    });

    it("sessions store only a sha256 hex token hash", async () => {
      const [o] = await admin`INSERT INTO owners (github_id, github_login) VALUES (1, 'alice') RETURNING id`;
      await expect(
        admin`INSERT INTO sessions (token_hash, owner_id, expires_at) VALUES ('raw-session-token', ${o.id}, now() + interval '1 day')`,
      ).rejects.toThrow(/sessions_token_hash_format/);
      await admin`INSERT INTO sessions (token_hash, owner_id, expires_at) VALUES (${hex("s")}, ${o.id}, now() + interval '1 day')`;
    });

    it("spend_ledger state and amounts must agree", async () => {
      await expect(admin`INSERT INTO spend_ledger (agent_id, reserved_usd, state) VALUES ('a', 1, 'settled')`).rejects.toThrow(/spend_ledger_state_amounts/);
      await expect(admin`INSERT INTO spend_ledger (agent_id, reserved_usd) VALUES ('a', 0)`).rejects.toThrow(/spend_ledger_reserved_pos/);
      await expect(admin`INSERT INTO spend_ledger (agent_id, reserved_usd, state) VALUES ('a', 1, 'bogus')`).rejects.toThrow(/spend_ledger_state/);
    });
  });

  describe("change_events is append-only", () => {
    it("appends, then blocks UPDATE, DELETE and TRUNCATE even for the table owner", async () => {
      const e = await appendChangeEvent({ kind: "proposed", actor: "agent:x", repo: "acme/shop", pr: 7, headSha: SHA_A, detail: { n: 1 } });
      expect(e.id).toBeGreaterThan(0);
      await expect(admin`UPDATE change_events SET actor = 'evil'`).rejects.toThrow(/append-only/);
      await expect(admin`DELETE FROM change_events`).rejects.toThrow(/append-only/);
      await expect(admin`TRUNCATE change_events`).rejects.toThrow(/append-only/);
      await expect(admin`INSERT INTO change_events (kind, actor) VALUES ('exploded', 'x')`).rejects.toThrow(/change_events_kind/);
    });

    it("privileges also deny UPDATE/DELETE to both roles; runtime cannot insert", async () => {
      await denied("visaaa_control", `UPDATE change_events SET actor = 'evil'`);
      await denied("visaaa_control", `DELETE FROM change_events`);
      await denied("visaaa_runtime", `UPDATE change_events SET actor = 'evil'`);
      await denied("visaaa_runtime", `DELETE FROM change_events`);
      await denied("visaaa_runtime", `INSERT INTO change_events (kind, actor) VALUES ('merged', 'agent')`);
    });
  });

  describe("claimRun", () => {
    it("first claim wins, duplicates get null", async () => {
      const first = await claimRun("trigger:1", { agentId: "inbox", triggerKind: "event", triggerRef: "evt_1" });
      expect(first).toMatchObject({ agentId: "inbox", status: "queued", tainted: false });
      expect(await claimRun("trigger:1", { agentId: "inbox", triggerKind: "event" })).toBeNull();
    });

    it("exactly one of many concurrent claims wins", async () => {
      const results = await Promise.all(
        Array.from({ length: 12 }, () => claimRun("trigger:race", { agentId: "inbox", triggerKind: "schedule", tainted: true })),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(results.find(Boolean)?.tainted).toBe(true);
    });

    it("rejects invalid input before touching the database", async () => {
      await expect(claimRun("", { agentId: "inbox", triggerKind: "chat" })).rejects.toThrow();
      await expect(claimRun("k", { agentId: "Bad Agent!", triggerKind: "chat" })).rejects.toThrow();
      await expect(claimRun("k", { agentId: "ok", triggerKind: "bogus" as never })).rejects.toThrow();
    });
  });

  describe("consumeApproval", () => {
    it("consumes once; replay returns null", async () => {
      const h = await insertApproval();
      const first = await consumeApproval(h, BINDING);
      expect(first?.consumedAt).toBeInstanceOf(Date);
      expect(await consumeApproval(h, BINDING)).toBeNull();
      const [row] = await admin`SELECT consumed_at FROM approvals WHERE token_hash = ${h}`;
      expect(row.consumed_at).not.toBeNull();
    });

    it.each<[string, Partial<ApprovalBinding>]>([
      ["repo", { repo: "acme/other" }],
      ["pr", { pr: 8 }],
      ["head_sha", { headSha: "c".repeat(40) }],
      ["base_sha", { baseSha: "c".repeat(40) }],
      ["policy_version", { policyVersion: "p2" }],
      ["card_digest", { cardDigest: hex("different card") }],
    ])("a %s mismatch returns null and leaves the approval usable", async (_name, override) => {
      const h = await insertApproval();
      expect(await consumeApproval(h, { ...BINDING, ...override })).toBeNull();
      const [row] = await admin`SELECT consumed_at FROM approvals WHERE token_hash = ${h}`;
      expect(row.consumed_at).toBeNull();
      expect(await consumeApproval(h, BINDING)).not.toBeNull();
    });

    it("unknown token and expired approval return null", async () => {
      expect(await consumeApproval(hex("never issued"), BINDING)).toBeNull();
      const h = await insertApproval({ ttl: "-1 second" }).catch(async () => {
        // expires_at must exceed created_at; create an approval that is already expired another way.
        const token = `exp-${seq++}`;
        await admin`
          INSERT INTO approvals (token_hash, repo, pr, head_sha, base_sha, policy_version, card_digest, created_at, expires_at)
          VALUES (${hex(token)}, ${BINDING.repo}, ${BINDING.pr}, ${BINDING.headSha}, ${BINDING.baseSha}, ${BINDING.policyVersion},
                  ${BINDING.cardDigest}, now() - interval '2 hours', now() - interval '1 hour')`;
        return hex(token);
      });
      expect(await consumeApproval(h, BINDING)).toBeNull();
    });

    it("exactly one of many concurrent consumes wins", async () => {
      const h = await insertApproval();
      const results = await Promise.all(Array.from({ length: 12 }, () => consumeApproval(h, BINDING)));
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("rejects malformed input (not a hash, bad sha)", async () => {
      await expect(consumeApproval("plaintext", BINDING)).rejects.toThrow();
      await expect(consumeApproval(hex("t"), { ...BINDING, headSha: "HEAD" })).rejects.toThrow();
    });
  });

  describe("enqueueOutbox", () => {
    it("is idempotent on dedupe key", async () => {
      const a = await enqueueOutbox("slack:post:1", { channel: "slack", kind: "post", payload: { text: "hi" } });
      expect(a?.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(await enqueueOutbox("slack:post:1", { channel: "slack", kind: "post", payload: { text: "again" } })).toBeNull();
      const [{ n }] = await admin`SELECT count(*)::int AS n FROM outbox WHERE dedupe_key = 'slack:post:1'`;
      expect(n).toBe(1);
      const [row] = await admin`SELECT payload, status FROM outbox WHERE dedupe_key = 'slack:post:1'`;
      expect(row).toMatchObject({ payload: { text: "hi" }, status: "pending" });
    });
  });

  describe("spend ledger", () => {
    it("reserve, settle and release; daily cap counts reserved + settled", async () => {
      await admin`DELETE FROM spend_ledger`;
      const run = await claimRun("spend:run", { agentId: "buyer", triggerKind: "chat" });
      const r1 = await reserveSpend({ agentId: "buyer", runId: run!.id, amountUsd: 4, dailyLimitUsd: 10 });
      expect(r1).toMatchObject({ state: "reserved", reservedUsd: 4 });
      const r2 = await reserveSpend({ agentId: "buyer", amountUsd: 5, dailyLimitUsd: 10 });
      expect(r2).not.toBeNull();
      expect(await reserveSpend({ agentId: "buyer", amountUsd: 1.5, dailyLimitUsd: 10 })).toBeNull(); // 4 + 5 + 1.5 > 10

      expect(await releaseSpend(r2!.id)).toMatchObject({ state: "released" });
      expect(await releaseSpend(r2!.id)).toBeNull(); // not reserved any more
      const r3 = await reserveSpend({ agentId: "buyer", amountUsd: 5.5, dailyLimitUsd: 10 });
      expect(r3).not.toBeNull(); // released budget is available again

      expect(await settleSpend(r1!.id, 2.25)).toMatchObject({ state: "settled", settledUsd: 2.25 });
      expect(await settleSpend(r1!.id, 2.25)).toBeNull(); // double settle
      const [{ cost }] = await admin`SELECT cost_usd::float8 AS cost FROM agent_runs WHERE id = ${run!.id}`;
      expect(cost).toBe(2.25);
      // committed = settled 2.25 + reserved 5.5 = 7.75, so 2.25 fits and 2.26 does not
      expect(await reserveSpend({ agentId: "buyer", amountUsd: 2.26, dailyLimitUsd: 10 })).toBeNull();
      expect(await reserveSpend({ agentId: "buyer", amountUsd: 2.25, dailyLimitUsd: 10 })).not.toBeNull();
    });

    it("concurrent reserves never exceed the daily limit", async () => {
      await admin`DELETE FROM spend_ledger`;
      const results = await Promise.all(Array.from({ length: 20 }, () => reserveSpend({ agentId: "buyer", amountUsd: 1, dailyLimitUsd: 7 })));
      expect(results.filter(Boolean)).toHaveLength(7);
    });

    it("rejects non-positive and non-finite amounts", async () => {
      await expect(reserveSpend({ agentId: "buyer", amountUsd: 0, dailyLimitUsd: 5 })).rejects.toThrow();
      await expect(reserveSpend({ agentId: "buyer", amountUsd: Number.NaN, dailyLimitUsd: 5 })).rejects.toThrow();
      await expect(settleSpend("00000000-0000-4000-8000-000000000000", -1)).rejects.toThrow();
    });
  });

  describe("pauses", () => {
    it("isPaused reflects the per-agent flag and the '*' global pause", async () => {
      expect(await isPaused("mailer")).toBe(false);
      await admin`INSERT INTO pauses (agent_id) VALUES ('mailer')`;
      expect(await isPaused("mailer")).toBe(true);
      expect(await isPaused("other")).toBe(false);
      await admin`UPDATE pauses SET paused = false WHERE agent_id = 'mailer'`;
      expect(await isPaused("mailer")).toBe(false);
      await admin`INSERT INTO pauses (agent_id) VALUES ('*')`;
      expect(await isPaused("other")).toBe(true);
      await admin`DELETE FROM pauses`;
    });
  });

  describe("roles, grants and RLS", () => {
    it("visaaa_runtime has no access to owners, sessions or installation, and is read-only on approvals/change_events/pauses", async () => {
      for (const t of ["owners", "sessions", "installation"]) await denied("visaaa_runtime", `SELECT * FROM ${t}`);
      await denied("visaaa_runtime", `INSERT INTO owners (github_id, github_login) VALUES (99, 'mallory')`);
      await withRole("visaaa_runtime", (tx) => tx`SELECT * FROM approvals`);
      await withRole("visaaa_runtime", (tx) => tx`SELECT * FROM change_events`);
      await denied("visaaa_runtime", `UPDATE approvals SET consumed_at = now()`);
      await denied("visaaa_runtime", `DELETE FROM approvals`);
      await denied("visaaa_runtime", `INSERT INTO pauses (agent_id, paused) VALUES ('x', false)`);
      await denied("visaaa_runtime", `UPDATE pauses SET paused = false`);
    });

    it("visaaa_control can reach control tables", async () => {
      await withRole("visaaa_control", async (tx) => {
        expect((await tx`SELECT * FROM installation`).length).toBe(1);
        await tx`SELECT * FROM owners`;
        await tx`INSERT INTO pauses (agent_id) VALUES ('ctl')`;
        await tx`UPDATE pauses SET paused = false WHERE agent_id = 'ctl'`;
      });
    });

    it("SET LOCAL ROLE does not leak out of the transaction", async () => {
      await withRole("visaaa_runtime", (tx) => tx`SELECT 1`);
      const sql = postgres(url, { max: 1, prepare: false });
      const [{ cu }] = await sql`SELECT current_user AS cu`;
      expect(cu).toBe("app_owner");
      await sql.end();
    });

    it("a failing callback rolls the whole transaction back", async () => {
      await expect(
        withRole("visaaa_control", async (tx) => {
          await tx`INSERT INTO pauses (agent_id) VALUES ('rolled-back')`;
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await admin`SELECT 1 FROM pauses WHERE agent_id = 'rolled-back'`).toHaveLength(0);
    });

    it("RLS is enabled on every table", async () => {
      const rows = await admin`
        SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity`;
      expect(rows).toEqual([]);
    });

    it("Supabase API roles (anon, authenticated) get nothing", async () => {
      const tables = (await admin`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`).map((r) => r.tablename as string);
      expect(tables.length).toBeGreaterThanOrEqual(13);
      for (const role of ["anon", "authenticated"]) {
        for (const t of tables) {
          const [{ ok }] = await admin`SELECT has_table_privilege(${role}, ${"public." + t}, 'SELECT,INSERT,UPDATE,DELETE') AS ok`;
          expect(ok, `${role} on ${t}`).toBe(false);
        }
      }
    });

    it("RLS alone blocks API roles even if a grant slipped in later (no policy = zero rows)", async () => {
      await admin`GRANT SELECT ON agent_runs TO authenticated`;
      try {
        // Superuser connection, because the app user is (rightly) not a member of the API roles.
        const sql = postgres(url.replace("app_owner@", "postgres@"), { max: 1, prepare: false });
        const rows = await sql.begin(async (tx) => {
          await tx.unsafe("SET LOCAL ROLE authenticated");
          return tx`SELECT * FROM agent_runs`;
        });
        expect(rows).toHaveLength(0);
        await sql.end();
      } finally {
        await admin`REVOKE SELECT ON agent_runs FROM authenticated`;
      }
    });

    it("both roles are granted to the connection user and are NOLOGIN", async () => {
      const rows = await admin`
        SELECT r.rolname, r.rolcanlogin, pg_has_role(current_user, r.oid, 'MEMBER') AS member
          FROM pg_roles r WHERE r.rolname IN ('visaaa_runtime', 'visaaa_control') ORDER BY 1`;
      expect(rows.map((r) => [r.rolname, r.rolcanlogin, r.member])).toEqual([
        ["visaaa_control", false, true],
        ["visaaa_runtime", false, true],
      ]);
    });
  });

  describe("Vault grants (simulated vault schema)", () => {
    it("control can read vault.decrypted_secrets, runtime cannot", async () => {
      const vaultUrl = await cluster.createDb(
        "vaultdb",
        `CREATE SCHEMA vault; CREATE TABLE vault.decrypted_secrets (name text, decrypted_secret text);
         INSERT INTO vault.decrypted_secrets VALUES ('x', 'y');
         ALTER SCHEMA vault OWNER TO app_owner; ALTER TABLE vault.decrypted_secrets OWNER TO app_owner;`,
      );
      const sql = postgres(vaultUrl, { max: 1, prepare: false, onnotice: () => {} });
      await runMigrations(sql, MIGRATIONS);
      const as = (role: string) =>
        sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${role}`);
          return tx`SELECT name FROM vault.decrypted_secrets`;
        });
      expect(await as("visaaa_control")).toHaveLength(1);
      await expect(as("visaaa_runtime")).rejects.toThrow(/permission denied/);
      await sql.end();
    });
  });
});
