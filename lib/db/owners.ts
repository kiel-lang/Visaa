import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { getSql, withRole, type Tx } from "./index";

/**
 * Owners, console sessions and the installation claim. Control role only.
 *
 * Sessions: the browser holds a random 256-bit token; the database stores
 * only its sha256 (hex). A session is valid while it is unrevoked, unexpired
 * and its owner still exists and is not disabled.
 */

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const uuid = z.uuid();
const login = z.string().regex(/^[A-Za-z0-9-]{1,39}$/);
const githubId = z.number().int().positive();
const repoFull = z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/);
const tokenFormat = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const bigintish = z.union([z.string(), z.number(), z.bigint()]).transform(Number);

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export type SessionOwner = { ownerId: string; githubLogin: string };
export type NewSession = { token: string; expiresAt: Date };

async function insertSession(tx: Tx, ownerId: string, now: Date): Promise<NewSession> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  await tx`
    INSERT INTO sessions (token_hash, owner_id, created_at, expires_at)
    VALUES (${hashToken(token)}, ${uuid.parse(ownerId)}, ${now}, ${expiresAt})`;
  return { token, expiresAt };
}

/** Start a 30-day session for an existing, enabled owner. */
export async function createSession(ownerId: string, now = new Date()): Promise<NewSession> {
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`SELECT 1 FROM owners WHERE id = ${uuid.parse(ownerId)} AND disabled_at IS NULL`;
    if (rows.length === 0) throw new Error("unknown owner");
    return insertSession(tx, ownerId, now);
  });
}

/**
 * Resolve a session token to its owner, rechecking the owner row. Returns
 * null for anything malformed, unknown, expired, revoked or ownerless.
 */
export async function verifySession(token: string | undefined | null): Promise<SessionOwner | null> {
  const t = tokenFormat.safeParse(token);
  if (!t.success) return null;
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      UPDATE sessions s
         SET last_seen_at = now()
        FROM owners o
       WHERE s.token_hash = ${hashToken(t.data)}
         AND s.revoked_at IS NULL
         AND s.expires_at > now()
         AND o.id = s.owner_id
         AND o.disabled_at IS NULL
      RETURNING o.id AS owner_id, o.github_login`;
    if (rows.length === 0) return null;
    const r = z.object({ owner_id: uuid, github_login: login }).parse(rows[0]);
    return { ownerId: r.owner_id, githubLogin: r.github_login };
  });
}

/** Revoke a session (logout). Unknown tokens are ignored. */
export async function revokeSession(token: string | undefined | null): Promise<void> {
  const t = tokenFormat.safeParse(token);
  if (!t.success) return;
  await withRole("visaaa_control", (tx) => tx`UPDATE sessions SET revoked_at = now() WHERE token_hash = ${hashToken(t.data)} AND revoked_at IS NULL`);
}

/** An enabled owner by GitHub id (used at login). */
export async function findOwnerByGithubId(id: number): Promise<{ ownerId: string; githubLogin: string } | null> {
  const gid = githubId.parse(id);
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`SELECT id, github_login FROM owners WHERE github_id = ${gid} AND disabled_at IS NULL`;
    if (rows.length === 0) return null;
    const r = z.object({ id: uuid, github_login: login }).parse(rows[0]);
    return { ownerId: r.id, githubLogin: r.github_login };
  });
}

/** Keep the stored login in step with GitHub (logins can be renamed). */
export async function updateOwnerLogin(ownerId: string, githubLogin: string): Promise<void> {
  await withRole("visaaa_control", (tx) => tx`UPDATE owners SET github_login = ${login.parse(githubLogin)} WHERE id = ${uuid.parse(ownerId)}`);
}

/** True once someone has claimed this install. A missing schema counts as unclaimed. */
export async function isClaimed(): Promise<boolean> {
  // Before the first database update neither the roles nor the table exist, and
  // SET ROLE on a missing role fails with a generic error code. Ask first, as the
  // connection's own user: an install with no schema yet has no owner.
  const [ready] = await getSql()<{ ok: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'visaaa_control')
       AND to_regclass('public.owners') IS NOT NULL AS ok`;
  if (!ready?.ok) return false;
  try {
    return await withRole("visaaa_control", async (tx) => (await tx`SELECT 1 FROM owners LIMIT 1`).length > 0);
  } catch (e) {
    if ((e as { code?: string }).code === "42P01") return false; // undefined_table: migrations not applied yet
    throw e;
  }
}

/* ------------------------------------------------------------------ */
/* Claim                                                                */
/* ------------------------------------------------------------------ */

export const ClaimInputSchema = z
  .object({
    repo: repoFull,
    repositoryId: githubId,
    gatekeeperAppId: githubId,
    gatekeeperInstallationId: githubId,
    githubId,
    githubLogin: login,
  })
  .strict();
export type ClaimInput = z.infer<typeof ClaimInputSchema>;

export class ClaimRefused extends Error {}

/**
 * Persist a verified gatekeeper install in ONE control transaction: upsert the
 * installation row, insert the owner, open a session. The installation row is
 * locked first, so concurrent claims serialize; once any owner exists, only an
 * existing owner may claim again (a reinstall), anyone else is refused.
 */
export async function claimInstallation(input: ClaimInput, now = new Date()): Promise<SessionOwner & NewSession> {
  const c = ClaimInputSchema.parse(input);
  return withRole("visaaa_control", async (tx) => {
    await tx`INSERT INTO installation (id) VALUES (1) ON CONFLICT (id) DO NOTHING`;
    const [inst] = await tx`SELECT github_repo FROM installation WHERE id = 1 FOR UPDATE`;
    const owners = await tx`SELECT id, github_id FROM owners`;
    const existing = owners.find((o) => Number(o.github_id) === c.githubId);
    if (owners.length > 0 && !existing) throw new ClaimRefused("This VISAAA already has an owner. Ask them to add you.");
    if (inst?.github_repo && String(inst.github_repo).toLowerCase() !== c.repo.toLowerCase()) {
      throw new ClaimRefused("This VISAAA is already connected to a different repository.");
    }
    await tx`
      UPDATE installation
         SET github_repo = ${c.repo},
             github_repository_id = ${c.repositoryId},
             github_app_id = ${c.gatekeeperAppId},
             github_installation_id = ${c.gatekeeperInstallationId},
             setup_state = CASE WHEN setup_state = 'complete' THEN 'complete' ELSE 'in_progress' END
       WHERE id = 1`;
    const [o] = await tx`
      INSERT INTO owners (github_id, github_login, role)
      VALUES (${c.githubId}, ${c.githubLogin}, 'owner')
      ON CONFLICT (github_id) DO UPDATE SET github_login = EXCLUDED.github_login
      RETURNING id, github_login, disabled_at`;
    const owner = z.object({ id: uuid, github_login: login, disabled_at: z.date().nullable() }).parse(o);
    if (owner.disabled_at) throw new ClaimRefused("Your owner access was turned off.");
    const s = await insertSession(tx, owner.id, now);
    return { ownerId: owner.id, githubLogin: owner.github_login, ...s };
  });
}

/* ------------------------------------------------------------------ */
/* Installation row                                                     */
/* ------------------------------------------------------------------ */

const InstallationRowSchema = z.object({
  github_repo: z.string().nullable(),
  github_repository_id: bigintish.nullable(),
  github_app_id: bigintish.nullable(),
  github_installation_id: bigintish.nullable(),
  agent_app_id: bigintish.nullable(),
  agent_installation_id: bigintish.nullable(),
  slack_team_id: z.string().nullable(),
  channel: z.enum(["web", "slack"]).nullable(),
  setup_state: z.enum(["new", "in_progress", "complete"]),
});
export type Installation = {
  repo: string | null;
  repositoryId: number | null;
  gatekeeperAppId: number | null;
  gatekeeperInstallationId: number | null;
  agentAppId: number | null;
  agentInstallationId: number | null;
  slackTeamId: string | null;
  channel: "web" | "slack" | null;
  setupState: "new" | "in_progress" | "complete";
};

export async function getInstallation(): Promise<Installation | null> {
  return withRole("visaaa_control", async (tx) => {
    const rows = await tx`
      SELECT github_repo, github_repository_id, github_app_id, github_installation_id, agent_app_id,
             agent_installation_id, slack_team_id, channel, setup_state
        FROM installation WHERE id = 1`;
    if (rows.length === 0) return null;
    const r = InstallationRowSchema.parse(rows[0]);
    return {
      repo: r.github_repo,
      repositoryId: r.github_repository_id,
      gatekeeperAppId: r.github_app_id,
      gatekeeperInstallationId: r.github_installation_id,
      agentAppId: r.agent_app_id,
      agentInstallationId: r.agent_installation_id,
      slackTeamId: r.slack_team_id,
      channel: r.channel,
      setupState: r.setup_state,
    };
  });
}

export async function recordAgentInstallation(appId: number, installationId: number): Promise<void> {
  const a = githubId.parse(appId);
  const i = githubId.parse(installationId);
  await withRole("visaaa_control", (tx) => tx`UPDATE installation SET agent_app_id = ${a}, agent_installation_id = ${i} WHERE id = 1`);
}

/** The owner picked a channel; setup is finished. */
export async function completeSetup(channel: "web" | "slack"): Promise<void> {
  const ch = z.enum(["web", "slack"]).parse(channel);
  await withRole("visaaa_control", (tx) => tx`UPDATE installation SET channel = ${ch}, setup_state = 'complete' WHERE id = 1`);
}

const slackId = z.string().regex(/^[A-Z0-9]{2,32}$/);

/**
 * Link the Slack user who installed the app to the signed-in owner, so their
 * Slack button presses count as owner approvals.
 */
export async function linkSlack(ownerId: string, teamId: string, userId: string): Promise<void> {
  const o = uuid.parse(ownerId);
  const t = slackId.parse(teamId);
  const u = slackId.parse(userId);
  await withRole("visaaa_control", async (tx) => {
    // The same Slack user can be linked to one owner only.
    await tx`UPDATE owners SET slack_team_id = NULL, slack_user_id = NULL WHERE slack_team_id = ${t} AND slack_user_id = ${u} AND id <> ${o}`;
    const rows = await tx`UPDATE owners SET slack_team_id = ${t}, slack_user_id = ${u} WHERE id = ${o} AND disabled_at IS NULL RETURNING id`;
    if (rows.length === 0) throw new Error("unknown owner");
    await tx`UPDATE installation SET slack_team_id = ${t} WHERE id = 1`;
  });
}
