import { describe, expect, it, vi } from "vitest";
import { buildManifest } from "../lib/setup/github-flow";
import { buildSlackManifest, completeSlackInstall, slackCreateAppUrl, SlackCredentialsSchema } from "../lib/setup/slack";
import { nextStep, PRE_CLAIM_STEPS, type WizardFacts } from "../lib/setup/wizard";

const facts = (over: Partial<WizardFacts> = {}): WizardFacts => ({
  platformOk: true,
  pendingMigrations: [],
  gatekeeperCreated: true,
  claimed: true,
  agentInstalled: true,
  rulesetOk: true,
  setupComplete: true,
  ...over,
});

describe("wizard order", () => {
  it("shows exactly one next step, in order", () => {
    expect(nextStep(facts({ platformOk: false, pendingMigrations: null, claimed: false }))).toBe("checks");
    expect(nextStep(facts({ pendingMigrations: null }))).toBe("database");
    expect(nextStep(facts({ pendingMigrations: ["0003_setup.sql"] }))).toBe("database");
    expect(nextStep(facts({ claimed: false, gatekeeperCreated: false }))).toBe("gatekeeper-create");
    expect(nextStep(facts({ claimed: false }))).toBe("gatekeeper-install");
    expect(nextStep(facts({ agentInstalled: false, rulesetOk: false }))).toBe("agent");
    expect(nextStep(facts({ rulesetOk: false }))).toBe("protect");
    expect(nextStep(facts({ setupComplete: false }))).toBe("channel");
    expect(nextStep(facts())).toBe("done");
  });

  it("never goes past step 4 before the claim", () => {
    for (const over of [{ agentInstalled: false }, { rulesetOk: false }, { setupComplete: false }, {}]) {
      expect(PRE_CLAIM_STEPS).toContain(nextStep(facts({ ...over, claimed: false })));
    }
  });
});

describe("gatekeeper manifest", () => {
  it("allows the login callback", () => {
    const m = buildManifest("gatekeeper", "https://x.test", { owner: "o", name: "r" });
    expect("callback_urls" in m && m.callback_urls).toEqual(["https://x.test/setup/github/installed", "https://x.test/login/callback"]);
  });
});

describe("slack manifest", () => {
  it("asks for exactly the bot scopes and points at our endpoints", () => {
    const m = buildSlackManifest("https://x.test");
    expect(m.oauth_config.scopes.bot).toEqual(["chat:write", "im:history", "app_mentions:read", "users:read"]);
    expect(m.settings.event_subscriptions.request_url).toBe("https://x.test/api/slack/events");
    expect(m.settings.interactivity.request_url).toBe("https://x.test/api/slack/interactivity");
    expect(m.oauth_config.redirect_urls).toEqual(["https://x.test/setup/slack/callback"]);
  });
  it("builds the create-app link with the manifest url-encoded", () => {
    const u = slackCreateAppUrl("https://x.test");
    expect(u.startsWith("https://api.slack.com/apps?new_app=1&manifest_json=")).toBe(true);
    const json = decodeURIComponent(u.split("manifest_json=")[1]!);
    expect(JSON.parse(json)).toEqual(buildSlackManifest("https://x.test"));
  });
  it("checks pasted values loosely", () => {
    expect(SlackCredentialsSchema.safeParse({ signingSecret: "a".repeat(32), clientId: "123.456", clientSecret: "b".repeat(32) }).success).toBe(true);
    expect(SlackCredentialsSchema.safeParse({ signingSecret: "nope", clientId: "123.456", clientSecret: "b".repeat(32) }).success).toBe(false);
  });
});

describe("completeSlackInstall", () => {
  const base = { code: "c0de", redirectUri: "https://x.test/setup/slack/callback" };
  const secrets: Record<string, string> = { "slack.client_id": "1.2", "slack.client_secret": "s" };

  it("stores the bot token and links the installing user", async () => {
    const stored: Record<string, string> = {};
    const linkOwner = vi.fn(async () => {});
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(String(init?.body)).toContain("code=c0de");
      return Response.json({ ok: true, access_token: "xoxb-1", token_type: "bot", team: { id: "T1" }, authed_user: { id: "U1" } });
    });
    const out = await completeSlackInstall(
      { ...base, state: "s", expectedState: "s" },
      { fetch: fetchSpy as unknown as typeof fetch, getSecret: async (n) => secrets[n] ?? null, putSecret: async (k, v) => void (stored[k] = v), linkOwner },
    );
    expect(out).toEqual({ teamId: "T1", userId: "U1" });
    expect(stored["slack.bot_token"]).toBe("xoxb-1");
    expect(linkOwner).toHaveBeenCalledWith("T1", "U1");
  });

  it("refuses a state mismatch before calling Slack", async () => {
    const fetchSpy = vi.fn();
    await expect(
      completeSlackInstall({ ...base, state: "x", expectedState: "s" }, { fetch: fetchSpy as unknown as typeof fetch, getSecret: async () => "v", putSecret: async () => {}, linkOwner: async () => {} }),
    ).rejects.toThrow(/expired/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("stores nothing when Slack refuses", async () => {
    const putSecret = vi.fn();
    await expect(
      completeSlackInstall(
        { ...base, state: "s", expectedState: "s" },
        { fetch: (async () => Response.json({ ok: false, error: "invalid_code" })) as typeof fetch, getSecret: async (n) => secrets[n] ?? null, putSecret, linkOwner: async () => {} },
      ),
    ).rejects.toThrow(/didn't finish/);
    expect(putSecret).not.toHaveBeenCalled();
  });
});
