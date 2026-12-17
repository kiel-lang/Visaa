import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { completeLogin, LoginError, requireOwner, stateMatches, type LoginDeps } from "../lib/auth";
import { closeDb } from "../lib/db";
import {
  claimInstallation,
  ClaimRefused,
  createSession,
  getInstallation,
  hashToken,
  isClaimed,
  linkSlack,
  revokeSession,
  SESSION_TTL_MS,
  verifySession,
  type ClaimInput,
} from "../lib/db/owners";
import { runMigrations } from "../scripts/migrator";
import { pgAvailable, startCluster, type TestCluster } from "./helpers/pg";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");

const claim = (githubId: number, githubLogin: string): ClaimInput => ({
  repo: "acme-co/ops",
  repositoryId: 100,
  gatekeeperAppId: 42,
  gatekeeperInstallationId: 9,
  githubId,
  githubLogin,
});

describe("login state (no database)", () => {
  it("matches only identical, non-empty states", () => {
    expect(stateMatches("abc", "abc")).toBe(true);
    expect(stateMatches("abc", "abd")).toBe(false);
    expect(stateMatches("abc", "abcd")).toBe(false);
    expect(stateMatches(undefined, "abc")).toBe(false);
    expect(stateMatches("", "")).toBe(false);
  });

  it("refuses a callback whose state doesn't match the cookie, before any network call", async () => {
    const fetchSpy = vi.fn();
    const getSecret = vi.fn(async () => "x");
    const deps: LoginDeps = {
      fetch: fetchSpy as unknown as typeof fetch,
      repo: { owner: "acme-co", name: "ops" },
      getSecret,
      findOwner: vi.fn(),
      updateLogin: vi.fn(),
      createSession: vi.fn(),
    };
    const args = { code: "abc123", redirectUri: "https://x.test/login/callback" };
    await expect(completeLogin({ ...args, state: "evil", expectedState: "good-state" }, deps)).rejects.toThrow(LoginError);
    await expect(completeLogin({ ...args, state: "good-state", expectedState: undefined }, deps)).rejects.toThrow(/expired/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(getSecret).not.toHaveBeenCalled();
  });
});

describe.skipIf(!pgAvailable)("sessions, owners and the claim (real Postgres)", () => {
  let cluster: TestCluster;
  let admin: postgres.Sql;

  beforeAll(async () => {
    cluster = await startCluster();
    const url = await cluster.createDb("auth");
    process.env.POSTGRES_URL = url;
    const mig = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
    await runMigrations(mig, MIGRATIONS);
    await mig.end();
    admin = postgres(url, { max: 2, prepare: false, onnotice: () => {} });
  }, 60_000);
  afterAll(async () => {
    await closeDb();
    await admin?.end({ timeout: 2 });
    await cluster?.stop();
  });
  beforeEach(async () => {
    await admin`DELETE FROM sessions`;
    await admin`DELETE FROM owners`;
  });

  it("claims once: installation row, owner and session in one go", async () => {
    expect(await isClaimed()).toBe(false);
    const s = await claimInstallation(claim(5, "dana"));
    expect(s.githubLogin).toBe("dana");
    expect(await isClaimed()).toBe(true);
    const inst = await getInstallation();
    expect(inst).toMatchObject({ repo: "acme-co/ops", repositoryId: 100, gatekeeperAppId: 42, gatekeeperInstallationId: 9, setupState: "in_progress" });
    const [o] = await admin`SELECT role FROM owners WHERE github_id = 5`;
    expect(o.role).toBe("owner");
    expect(await verifySession(s.token)).toEqual({ ownerId: s.ownerId, githubLogin: "dana" });
  });

  it("refuses a second claim by someone else, but lets the owner reinstall", async () => {
    await claimInstallation(claim(5, "dana"));
    await expect(claimInstallation(claim(6, "sam"))).rejects.toThrow(ClaimRefused);
    expect((await admin`SELECT github_login FROM owners`).map((r) => r.github_login)).toEqual(["dana"]);
    const again = await claimInstallation(claim(5, "dana-renamed"));
    expect(again.githubLogin).toBe("dana-renamed");
  });

  it("lets exactly one of two racing claims win", async () => {
    const results = await Promise.allSettled([claimInstallation(claim(7, "ana")), claimInstallation(claim(8, "ben"))]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(ClaimRefused);
    expect(await admin`SELECT 1 FROM owners`).toHaveLength(1);
  });

  it("stores only the sha256 of the token, with a 30-day expiry", async () => {
    const { ownerId } = await claimInstallation(claim(5, "dana"));
    const now = new Date();
    const s = await createSession(ownerId, now);
    expect(s.expiresAt.getTime() - now.getTime()).toBe(SESSION_TTL_MS);
    const rows = await admin`SELECT token_hash, expires_at FROM sessions WHERE owner_id = ${ownerId}`;
    expect(rows.map((r) => r.token_hash)).toContain(hashToken(s.token));
    const dump = JSON.stringify(await admin`SELECT * FROM sessions`);
    expect(dump).not.toContain(s.token);
  });

  it("verifies live sessions and rejects expired, revoked, malformed and unknown ones", async () => {
    const { ownerId } = await claimInstallation(claim(5, "dana"));
    const live = await createSession(ownerId);
    expect(await verifySession(live.token)).toMatchObject({ ownerId });

    const old = await createSession(ownerId, new Date(Date.now() - SESSION_TTL_MS - 60_000));
    expect(await verifySession(old.token)).toBeNull();

    await revokeSession(live.token);
    expect(await verifySession(live.token)).toBeNull();

    expect(await verifySession("not a token")).toBeNull();
    expect(await verifySession("A".repeat(43))).toBeNull();
    expect(await verifySession(undefined)).toBeNull();
  });

  it("requireOwner: ok for a live session, 401 once the owner is deleted or disabled", async () => {
    const { ownerId, token } = await claimInstallation(claim(5, "dana"));
    const cookie = { readCookie: async () => token };
    const ok = await requireOwner(cookie);
    expect(ok.ok && ok.ownerId === ownerId && ok.githubLogin === "dana").toBe(true);

    await admin`UPDATE owners SET disabled_at = now() WHERE id = ${ownerId}`;
    expect((await requireOwner(cookie)).ok).toBe(false);

    await admin`UPDATE owners SET disabled_at = NULL WHERE id = ${ownerId}`;
    expect((await requireOwner(cookie)).ok).toBe(true);
    await admin`DELETE FROM owners WHERE id = ${ownerId}`;
    const gone = await requireOwner(cookie);
    expect(gone.ok).toBe(false);
    if (!gone.ok) expect(gone.response.status).toBe(401);
  });

  it("links the installing Slack user to the owner", async () => {
    const { ownerId } = await claimInstallation(claim(5, "dana"));
    await linkSlack(ownerId, "T0001", "U0001");
    const [o] = await admin`SELECT slack_team_id, slack_user_id FROM owners WHERE id = ${ownerId}`;
    expect(o).toEqual({ slack_team_id: "T0001", slack_user_id: "U0001" });
    expect((await getInstallation())?.slackTeamId).toBe("T0001");
  });

  it("logs in an existing owner who is still a repo admin, and no one else", async () => {
    const { ownerId } = await claimInstallation(claim(5, "dana"));
    const { findOwnerByGithubId, updateOwnerLogin } = await import("../lib/db/owners");
    const mk = (user: { login: string; id: number }, permission: string): LoginDeps => ({
      repo: { owner: "acme-co", name: "ops" },
      getSecret: async () => "secret",
      findOwner: findOwnerByGithubId,
      updateLogin: updateOwnerLogin,
      createSession: (id) => createSession(id),
      fetch: (async (url: string) => {
        if (url.includes("/login/oauth/access_token")) return Response.json({ access_token: "ut" });
        if (url.endsWith("/user")) return Response.json({ ...user, type: "User" });
        if (url.includes("/permission")) return Response.json({ permission });
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch,
    });
    const args = { code: "abc", state: "s1", expectedState: "s1", redirectUri: "https://x.test/login/callback" };

    const s = await completeLogin(args, mk({ login: "dana", id: 5 }, "admin"));
    expect(s.ownerId).toBe(ownerId);
    expect(await verifySession(s.token)).toMatchObject({ ownerId });

    await expect(completeLogin(args, mk({ login: "sam", id: 6 }, "admin"))).rejects.toThrow(/isn't an owner/);
    await expect(completeLogin(args, mk({ login: "dana", id: 5 }, "write"))).rejects.toThrow(/no longer an admin/);
  });
});
