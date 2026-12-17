import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildManifest, claimOwner, completeManifest, mainRuleset, manifestPostUrl, verifyAgentInstallation, type SetupDeps } from "../lib/setup/github-flow";

const repo = { owner: "acme-co", name: "ops" };

function deps(routes: Record<string, (init?: RequestInit) => Response>, secrets: Record<string, string> = {}): SetupDeps & { stored: Record<string, string> } {
  const stored: Record<string, string> = { ...secrets };
  return {
    repo,
    stored,
    putSecret: async (k, v) => {
      stored[k] = v;
    },
    getSecret: async (k) => stored[k] ?? null,
    fetch: (async (url: string, init?: RequestInit) => {
      const key = Object.keys(routes).find((r) => url.includes(r));
      if (!key) throw new Error(`unexpected fetch ${url}`);
      return routes[key](init);
    }) as typeof fetch,
  };
}

const conversion = (owner: string) => ({
  id: 42,
  slug: "visaaa-ops-gatekeeper",
  client_id: "Iv1.x",
  client_secret: "cs",
  webhook_secret: "wh",
  pem: "-----BEGIN RSA PRIVATE KEY-----",
  owner: { login: owner, id: 7 },
  html_url: "https://github.com/apps/visaaa-ops-gatekeeper",
});

describe("manifest", () => {
  it("keeps app names within GitHub's limit and private", () => {
    const m = buildManifest("gatekeeper", "https://x.vercel.app", { owner: "o", name: "a-very-long-repository-name-for-testing" });
    expect(m.name.length).toBeLessThanOrEqual(34);
    expect(m.name.endsWith("-gatekeeper")).toBe(true);
    expect(m.public).toBe(false);
  });
  it("gives the agent app no status, admin or webhook powers", () => {
    const m = buildManifest("agent", "https://x.vercel.app", repo);
    expect(m.default_permissions).toEqual({ contents: "write", pull_requests: "write", metadata: "read" });
    expect(m.hook_attributes.active).toBe(false);
  });
  it("posts to the org settings page for orgs", () => {
    expect(manifestPostUrl("Organization", "acme-co", "s")).toBe("https://github.com/organizations/acme-co/settings/apps/new?state=s");
    expect(manifestPostUrl("User", "acme-co", "s")).toBe("https://github.com/settings/apps/new?state=s");
  });
  it("requires the gatekeeper app as the status source", () => {
    const rs = mainRuleset(42);
    expect(JSON.stringify(rs)).toContain('"integration_id":42');
    expect(rs.bypass_actors).toEqual([]);
  });
});

describe("completeManifest", () => {
  it("stores credentials when the app belongs to the repo owner", async () => {
    const d = deps({ "/app-manifests/": () => Response.json(conversion("Acme-Co")) });
    await completeManifest("gatekeeper", "abcdefgh123", d);
    expect(d.stored["github.gatekeeper.app_id"]).toBe("42");
    expect(d.stored["github.gatekeeper.private_key"]).toContain("PRIVATE KEY");
  });
  it("refuses an app created under another account and stores nothing", async () => {
    const d = deps({ "/app-manifests/": () => Response.json(conversion("attacker")) });
    await expect(completeManifest("gatekeeper", "abcdefgh123", d)).rejects.toThrow(/created under "attacker"/);
    expect(d.stored).toEqual({});
  });
  it("rejects malformed codes before calling GitHub", async () => {
    const d = deps({});
    await expect(completeManifest("agent", "../../x", d)).rejects.toThrow(/malformed/);
  });
});

describe("claimOwner", () => {
  const secrets = { "github.gatekeeper.client_id": "Iv1.x", "github.gatekeeper.client_secret": "cs" };
  const base = {
    "login/oauth/access_token": () => Response.json({ access_token: "ut" }),
    "/user/installations/9/repositories": () => Response.json({ repositories: [{ id: 100, full_name: "acme-co/ops" }] }),
  };

  it("claims for a repo admin whose installation covers the repo", async () => {
    const d = deps(
      { ...base, "/user": () => Response.json({ login: "dana", id: 5, type: "User" }), "/permission": () => Response.json({ permission: "admin" }) },
      secrets,
    );
    expect(await claimOwner({ code: "c", installationId: 9 }, d)).toEqual({ githubLogin: "dana", githubId: 5, installationId: 9, repositoryId: 100 });
  });

  it("refuses a non-admin", async () => {
    const d = deps(
      { ...base, "/user": () => Response.json({ login: "sam", id: 6, type: "User" }), "/permission": () => Response.json({ permission: "write" }) },
      secrets,
    );
    await expect(claimOwner({ code: "c", installationId: 9 }, d)).rejects.toThrow(/isn't an admin/);
  });

  it("refuses an installation that doesn't cover the deployed repo", async () => {
    const d = deps(
      {
        ...base,
        "/user/installations/9/repositories": () => Response.json({ repositories: [{ id: 1, full_name: "acme-co/other" }] }),
        "/user": () => Response.json({ login: "dana", id: 5, type: "User" }),
        "/permission": () => Response.json({ permission: "admin" }),
      },
      secrets,
    );
    await expect(claimOwner({ code: "c", installationId: 9 }, d)).rejects.toThrow(/Install the app on acme-co\/ops/);
  });

  it("refuses a forged OAuth code", async () => {
    const d = deps({ "login/oauth/access_token": () => Response.json({ error: "bad_verification_code" }) }, secrets);
    await expect(claimOwner({ code: "c", installationId: 9 }, d)).rejects.toThrow(/sign-in didn't complete/);
  });
});

describe("verifyAgentInstallation", () => {
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const secrets = { "github.agent.app_id": "43", "github.agent.private_key": pem };

  it("accepts an installation scoped to exactly the deployed repo", async () => {
    const d = deps(
      {
        "/access_tokens": () => Response.json({ token: "it" }),
        "/installation/repositories": () => Response.json({ repositories: [{ id: 100, full_name: "acme-co/ops" }] }),
      },
      secrets,
    );
    expect(await verifyAgentInstallation(11, d)).toEqual({ installationId: 11, repositoryId: 100 });
  });

  it("refuses an installation id that isn't ours", async () => {
    const d = deps({ "/access_tokens": () => new Response("no", { status: 404 }) }, secrets);
    await expect(verifyAgentInstallation(11, d)).rejects.toThrow(/doesn't belong/);
  });

  it("refuses an installation spanning other repositories", async () => {
    const d = deps(
      {
        "/access_tokens": () => Response.json({ token: "it" }),
        "/installation/repositories": () =>
          Response.json({ repositories: [{ id: 100, full_name: "acme-co/ops" }, { id: 101, full_name: "acme-co/secret" }] }),
      },
      secrets,
    );
    await expect(verifyAgentInstallation(11, d)).rejects.toThrow(/only/);
  });
});
