import { describe, expect, it } from "vitest";
import {
  CapabilityDenied,
  ceilingViolations,
  checkFetchUrl,
  domainCovered,
  emailDomain,
  guard,
  hostMatches,
} from "../lib/agents/capabilities";
import type { AgentDeps, AuditEntry } from "../lib/agents/deps";
import type { AgentConfig, Capabilities } from "../lib/config/schemas";
import { CEILINGS, makeAgent } from "./helpers/fake-deps";

function setup(caps: Capabilities, opts: { ceilings?: Capabilities; paused?: boolean; fetch?: typeof fetch; ledger?: Partial<AgentDeps["ledger"]>; brain?: string[] } = {}) {
  // Built by hand so tests can use wildcard domains the config schema does not yet accept.
  const base = makeAgent({}).config;
  const agent: AgentConfig = { ...base, brain: opts.brain ?? [], capabilities: caps };
  const audits: AuditEntry[] = [];
  const g = guard(agent, opts.ceilings ?? CEILINGS, {
    runId: "run-1",
    deps: {
      audit: async (e) => {
        audits.push(e);
      },
      isPaused: async () => opts.paused ?? false,
      ledger: {
        reserveRun: async () => "ok",
        reserveSpend: async () => ({ ok: true, reservationId: "r" }),
        settleSpend: async () => {},
        ...opts.ledger,
      },
      fetch: opts.fetch,
    },
  });
  return { g, audits };
}

async function denied(p: Promise<unknown>, reason?: RegExp) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CapabilityDenied);
  if (reason) expect((err as CapabilityDenied).reason).toMatch(reason);
}

describe("host matching", () => {
  it("matches exactly without a wildcard", () => {
    expect(hostMatches("example.com", "example.com")).toBe(true);
    expect(hostMatches("www.example.com", "example.com")).toBe(false);
    expect(hostMatches("example.com.evil.test", "example.com")).toBe(false);
    expect(hostMatches("evilexample.com", "example.com")).toBe(false);
  });

  it("matches strict subdomains only with a leading *.", () => {
    expect(hostMatches("a.example.org", "*.example.org")).toBe(true);
    expect(hostMatches("a.b.example.org", "*.example.org")).toBe(true);
    expect(hostMatches("example.org", "*.example.org")).toBe(false);
    expect(hostMatches("evilexample.org", "*.example.org")).toBe(false);
    expect(hostMatches("example.org.evil.test", "*.example.org")).toBe(false);
  });

  it("checks wildcard coverage for ceilings", () => {
    expect(domainCovered("a.example.org", ["*.example.org"])).toBe(true);
    expect(domainCovered("*.a.example.org", ["*.example.org"])).toBe(true);
    expect(domainCovered("*.example.org", ["*.example.org"])).toBe(true);
    expect(domainCovered("*.example.org", ["example.org"])).toBe(false);
    expect(domainCovered("example.org", ["*.example.org"])).toBe(false);
  });
});

describe("checkFetchUrl", () => {
  const allowed = ["example.com", "*.example.org"];
  const bad: [string, RegExp][] = [
    ["http://example.com/", /https/],
    ["ftp://example.com/", /https/],
    ["https://127.0.0.1/", /IP/],
    ["https://2130706433/", /IP/],
    ["https://0x7f.1/", /IP/],
    ["https://[::1]/", /IP/],
    ["https://[::ffff:127.0.0.1]/", /IP/],
    ["https://user@example.com/", /user name/],
    ["https://user:pw@example.com/", /user name/],
    ["https://example.com:8443/", /port/],
    ["https://example.com.evil.test/", /not an allowed/],
    ["https://evil.test/#@example.com", /not an allowed/],
    ["https://example.org/", /not an allowed/],
    ["not a url", /valid URL/],
  ];
  it.each(bad)("rejects %s", (url, reason) => {
    const r = checkFetchUrl(url, allowed);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(reason);
  });

  it.each(["https://example.com/a?b=c", "https://EXAMPLE.com/", "https://example.com:443/", "https://news.example.org/x", "https://example.com./"])(
    "allows %s",
    (url) => expect(checkFetchUrl(url, allowed).ok).toBe(true),
  );
});

describe("emailDomain", () => {
  it("extracts a lowercase domain and rejects junk", () => {
    expect(emailDomain("Ann@Example.com")).toBe("example.com");
    expect(emailDomain("a@b@example.com")).toBeNull();
    expect(emailDomain("Ann <ann@example.com>")).toBeNull();
    expect(emailDomain("ann@[127.0.0.1]")).toBeNull();
    expect(emailDomain("ann@127.0.0.1")).toBeNull();
    expect(emailDomain("ann@example.com.")).toBeNull();
    expect(emailDomain("a@x.com,b@example.com")).toBeNull();
  });
});

describe("ceilingViolations", () => {
  it("accepts a subset", () => {
    expect(ceilingViolations({ "slack.post": { channels: ["#general"] }, spend: { usdPerDay: 1 } }, CEILINGS)).toEqual([]);
  });
  it("reports keys, channels, domains and numbers outside the ceiling", () => {
    const v = ceilingViolations(
      {
        "slack.post": { channels: ["#random"] },
        "web.fetch": { domains: ["evil.test"] },
        spend: { usdPerDay: 50 },
        runs: { maxPerDay: 11 },
      },
      CEILINGS,
    );
    expect(v.join("\n")).toMatch(/#random/);
    expect(v.join("\n")).toMatch(/evil\.test/);
    expect(v.join("\n")).toMatch(/spend/);
    expect(v.join("\n")).toMatch(/runs/);
    expect(ceilingViolations({ "email.draft": {} }, { spend: { usdPerDay: 1 } })[0]).toMatch(/email\.draft/);
  });
});

describe("guard", () => {
  it("allows an in-scope Slack channel and audits it", async () => {
    const { g, audits } = setup({ "slack.post": { channels: ["#general"] } });
    await g.assertSlackChannel("#general");
    expect(audits.at(-1)).toMatchObject({ outcome: "allowed", capability: "slack.post", target: "#general" });
  });

  it("denies a channel outside the agent's grant, and audits the denial", async () => {
    const { g, audits } = setup({ "slack.post": { channels: ["#general"] } });
    await denied(g.assertSlackChannel("#ops"), /may not post in #ops/);
    expect(audits.at(-1)).toMatchObject({ outcome: "denied", capability: "slack.post", target: "#ops" });
  });

  it("denies a channel the agent lists but the ceiling does not", async () => {
    const { g } = setup({ "slack.post": { channels: ["#general", "#secret"] } });
    await denied(g.assertSlackChannel("#secret"));
  });

  it("denies a capability the agent does not hold", async () => {
    const { g, audits } = setup({});
    await denied(g.assertSlackChannel("#general"), /does not have the slack\.post capability/);
    await denied(g.assertEmailDomain("a@example.com"), /email\.send/);
    await denied(g.assertFetchUrl("https://example.com/"), /web\.fetch/);
    await denied(g.assertBrainSection("overview"), /brain\.read/);
    await denied(g.assertCapability("propose-change"), /propose-change/);
    await denied(g.assertCapability("email.draft"), /email\.draft/);
    await denied(g.reserveRun("run-1", "k"), /runs/);
    await denied(g.reserveSpend("run-1", 0.1), /spend/);
    expect(audits.filter((a) => a.outcome === "denied")).toHaveLength(8);
  });

  it("denies a capability the agent holds but the ceiling does not", async () => {
    const { g } = setup({ "email.draft": {} }, { ceilings: { spend: { usdPerDay: 1 } } });
    expect(g.holds("email.draft")).toBe(false);
    await denied(g.assertCapability("email.draft"));
  });

  it("checks email domains, exact and wildcard", async () => {
    const { g } = setup(
      { "email.send": { domains: ["example.com", "*.example.net"] } },
      { ceilings: { "email.send": { domains: ["example.com", "*.example.net"] } } },
    );
    await g.assertEmailDomain("ann@example.com");
    await g.assertEmailDomain("ann@mail.example.net");
    await denied(g.assertEmailDomain("ann@example.net"), /may not email/);
    await denied(g.assertEmailDomain("ann@example.com.evil.test"), /may not email/);
    await denied(g.assertEmailDomain("ann@sub.example.com"), /may not email/);
    await denied(g.assertEmailDomain("not-an-address"), /valid email/);
  });

  it("checks fetch URLs against agent and ceiling", async () => {
    const { g } = setup({ "web.fetch": { domains: ["example.com", "*.example.org", "other.test"] } });
    await g.assertFetchUrl("https://example.com/");
    await g.assertFetchUrl("https://a.example.org/");
    await denied(g.assertFetchUrl("https://other.test/"), /not an allowed/); // not in ceiling
    for (const u of ["http://example.com/", "https://127.0.0.1/", "https://[::1]/", "https://user@example.com/", "https://example.com:8443/", "https://example.com.evil.test/"]) {
      await denied(g.assertFetchUrl(u));
    }
  });

  it("only lets brain_read reach listed sections", async () => {
    const { g } = setup({ "brain.read": {} }, { brain: ["overview"] });
    await g.assertBrainSection("overview");
    await denied(g.assertBrainSection("finances"), /finances/);
  });

  it("blocks every side effect when the agent is paused", async () => {
    const { g, audits } = setup(CEILINGS, { paused: true, brain: ["overview"] });
    await denied(g.assertActive(), /paused/);
    await denied(g.assertSlackChannel("#general"), /paused/);
    await denied(g.assertEmailDomain("a@example.com"), /paused/);
    await denied(g.assertFetchUrl("https://example.com/"), /paused/);
    await denied(g.assertBrainSection("overview"), /paused/);
    await denied(g.assertCapability("propose-change"), /paused/);
    await denied(g.assertCapability("email.draft"), /paused/);
    await denied(g.reserveRun("run-1", "k"), /paused/);
    await denied(g.reserveSpend("run-1", 0.1), /paused/);
    expect(audits.every((a) => a.outcome === "denied" && a.capability === "paused")).toBe(true);
  });

  it("treats a failing pause lookup as paused", async () => {
    const base = makeAgent({}).config;
    const g = guard({ ...base, capabilities: CEILINGS }, CEILINGS, {
      runId: "r",
      deps: {
        audit: async () => {},
        isPaused: async () => {
          throw new Error("db down");
        },
        ledger: { reserveRun: async () => "ok", reserveSpend: async () => ({ ok: true, reservationId: "r" }), settleSpend: async () => {} },
      },
    });
    await denied(g.assertSlackChannel("#general"), /paused/);
  });

  it("still denies when audit itself fails", async () => {
    const base = makeAgent({}).config;
    const g = guard({ ...base, capabilities: {} }, CEILINGS, {
      runId: "r",
      deps: {
        audit: async () => {
          throw new Error("audit down");
        },
        isPaused: async () => false,
        ledger: { reserveRun: async () => "ok", reserveSpend: async () => ({ ok: true, reservationId: "r" }), settleSpend: async () => {} },
      },
    });
    await denied(g.assertSlackChannel("#general"));
  });

  it("denies runs over the daily limit and spend over budget, using the lower of agent and ceiling", async () => {
    let seen: { maxPerDay?: number; usdPerDay?: number } = {};
    const { g } = setup(
      { runs: { maxPerDay: 3 }, spend: { usdPerDay: 9 } },
      {
        ledger: {
          reserveRun: async (a) => ((seen.maxPerDay = a.maxPerDay), "limit"),
          reserveSpend: async (a) => ((seen = { ...seen, usdPerDay: a.usdPerDay }), { ok: false }),
        },
      },
    );
    await denied(g.reserveRun("run-1", "k"), /already ran 3/);
    await denied(g.reserveSpend("run-1", 1), /budget/);
    expect(seen).toEqual({ maxPerDay: 3, usdPerDay: 5 });
    await denied(g.reserveSpend("run-1", 6), /does not fit/);
  });

  it("passes a duplicate occurrence through as 'duplicate'", async () => {
    const { g } = setup({ runs: { maxPerDay: 3 } }, { ledger: { reserveRun: async () => "duplicate" } });
    expect(await g.reserveRun("run-1", "k")).toBe("duplicate");
  });
});

describe("guarded fetch", () => {
  const caps: Capabilities = { "web.fetch": { domains: ["example.com"] } };

  it("uses manual redirects and follows same-host hops after re-checking", async () => {
    const calls: { url: string; redirect?: string }[] = [];
    const fake = (async (input: URL | string, init?: RequestInit) => {
      calls.push({ url: String(input), redirect: init?.redirect });
      if (String(input).endsWith("/a")) return new Response(null, { status: 301, headers: { location: "/b" } });
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
    }) as typeof fetch;
    const { g } = setup(caps, { fetch: fake });
    const res = await g.fetch("https://example.com/a");
    expect(await res.text()).toBe("ok");
    expect(calls).toEqual([
      { url: "https://example.com/a", redirect: "manual" },
      { url: "https://example.com/b", redirect: "manual" },
    ]);
  });

  it("denies a redirect to another host", async () => {
    const fake = (async () => new Response(null, { status: 302, headers: { location: "https://evil.test/" } })) as unknown as typeof fetch;
    const { g, audits } = setup(caps, { fetch: fake });
    await denied(g.fetch("https://example.com/"), /another host/);
    expect(audits.at(-1)).toMatchObject({ outcome: "denied", capability: "web.fetch" });
  });

  it("denies a same-host redirect that downgrades to http or changes port", async () => {
    for (const location of ["http://example.com/", "https://example.com:8443/", "https://127.0.0.1/"]) {
      const fake = (async () => new Response(null, { status: 302, headers: { location } })) as unknown as typeof fetch;
      const { g } = setup(caps, { fetch: fake });
      await denied(g.fetch("https://example.com/"));
    }
  });

  it("stops after too many redirects", async () => {
    const fake = (async () => new Response(null, { status: 302, headers: { location: "/again" } })) as unknown as typeof fetch;
    const { g } = setup(caps, { fetch: fake });
    await denied(g.fetch("https://example.com/"), /too many redirects/);
  });

  it("never calls fetch for a denied URL", async () => {
    let called = false;
    const fake = (async () => ((called = true), new Response("x"))) as unknown as typeof fetch;
    const { g } = setup(caps, { fetch: fake });
    await denied(g.fetch("https://example.com.evil.test/"));
    expect(called).toBe(false);
  });
});
