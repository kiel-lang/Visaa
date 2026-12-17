import type { AgentConfig, Capabilities, CapabilityKey } from "../config/schemas";
import { CAPABILITY_KEYS } from "../config/schemas";
import type { AgentDeps, AuditEntry } from "./deps";

/**
 * Runtime capability enforcement at the tool boundary.
 *
 * Config validation (lib/agents/load.ts) already excludes agents that don't
 * fit the ceilings. This module checks again on every call, against both the
 * agent's grant and the install ceiling, so a bug elsewhere cannot widen what
 * a tool does. Every denial is audited and throws CapabilityDenied.
 */

export class CapabilityDenied extends Error {
  readonly capability: AuditEntry["capability"];
  readonly reason: string;
  constructor(capability: AuditEntry["capability"], reason: string) {
    super(reason);
    this.name = "CapabilityDenied";
    this.capability = capability;
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// Pure scope helpers (shared with config loading)

/**
 * Does `host` match one allowed domain? Exact match, or a strict subdomain
 * when the domain is written with a leading "*." ("*.example.com" matches
 * "a.example.com", not "example.com" and not "example.com.evil.test").
 */
export function hostMatches(host: string, allowed: string): boolean {
  if (allowed.startsWith("*.")) {
    const base = allowed.slice(2);
    return host.length > base.length + 1 && host.endsWith("." + base);
  }
  return host === allowed;
}

export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  return allowed.some((d) => hostMatches(host, d));
}

/** Is a domain pattern (possibly "*.x") covered by a ceiling list? */
export function domainCovered(pattern: string, ceiling: readonly string[]): boolean {
  if (ceiling.includes(pattern)) return true;
  // A wildcard grant is only covered by a ceiling wildcard on the same or a parent domain.
  const probe = pattern.startsWith("*.") ? "x." + pattern.slice(2) : pattern;
  return ceiling.some((c) => c.startsWith("*.") && hostMatches(probe, c));
}

/**
 * Explain every way `caps` exceeds `ceilings`. Empty means it fits:
 * every key is present in the ceilings, channels and domains are subsets,
 * and numbers are at most the ceiling.
 */
export function ceilingViolations(caps: Capabilities, ceilings: Capabilities): string[] {
  const out: string[] = [];
  for (const key of Object.keys(caps) as CapabilityKey[]) {
    if (!CAPABILITY_KEYS.includes(key)) {
      out.push(`unknown capability "${key}"`);
      continue;
    }
    if (caps[key] === undefined) continue;
    if (ceilings[key] === undefined) {
      out.push(`"${key}" is not allowed by visaaa.permissions.json`);
      continue;
    }
  }
  const slack = caps["slack.post"], slackCeil = ceilings["slack.post"];
  if (slack && slackCeil) {
    for (const ch of slack.channels) if (!slackCeil.channels.includes(ch)) out.push(`slack.post: channel ${ch} is outside the ceiling`);
  }
  for (const key of ["email.send", "web.fetch"] as const) {
    const c = caps[key], ceil = ceilings[key];
    if (c && ceil) for (const d of c.domains) if (!domainCovered(d, ceil.domains)) out.push(`${key}: domain ${d} is outside the ceiling`);
  }
  if (caps.spend && ceilings.spend && caps.spend.usdPerDay > ceilings.spend.usdPerDay) {
    out.push(`spend: ${caps.spend.usdPerDay} USD/day is over the ceiling of ${ceilings.spend.usdPerDay}`);
  }
  if (caps.runs && ceilings.runs && caps.runs.maxPerDay > ceilings.runs.maxPerDay) {
    out.push(`runs: ${caps.runs.maxPerDay}/day is over the ceiling of ${ceilings.runs.maxPerDay}`);
  }
  return out;
}

/**
 * Parse and check a fetch URL. Returns the normalized URL or a reason.
 * https only, no userinfo, default port only, no IP literals, host allowed.
 */
export function checkFetchUrl(raw: string, allowed: readonly string[]): { ok: true; url: URL } | { ok: false; reason: string } {
  if (raw.length > 2048) return { ok: false, reason: "URL is too long" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "only https URLs may be fetched" };
  if (url.username || url.password) return { ok: false, reason: "URLs with a user name or password are not allowed" };
  if (url.port !== "") return { ok: false, reason: "only the default https port is allowed" };
  const host = url.hostname.replace(/\.$/, "");
  // WHATWG URL normalizes every IPv4 spelling (decimal, hex, short) to dotted form.
  if (host.startsWith("[") || /^[0-9.]+$/.test(host) || host.includes(":")) {
    return { ok: false, reason: "IP addresses are not allowed; use a domain name" };
  }
  if (!hostAllowed(host, allowed)) return { ok: false, reason: `${host} is not an allowed web domain for this agent` };
  return { ok: true, url };
}

/** Split an email address and return its lowercase domain, or null if malformed. */
export function emailDomain(address: string): string | null {
  const m = /^[^\s@<>,;:"()[\]\\]+@([a-z0-9.-]+)$/i.exec(address.trim());
  if (!m) return null;
  const domain = m[1].toLowerCase();
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..") || /^[0-9.]+$/.test(domain)) return null;
  return domain;
}

// ---------------------------------------------------------------------------
// The guard

export type GuardContext = {
  runId: string;
  deps: Pick<AgentDeps, "audit" | "isPaused" | "ledger"> & Partial<Pick<AgentDeps, "now" | "fetch">>;
};

export type Guard = ReturnType<typeof guard>;

export const MAX_REDIRECTS = 5;

/**
 * Checkers for one agent run. Each async checker first refuses if the agent
 * is paused, then checks the grant against both the agent config and the
 * install ceilings. Allowed side effects and all denials are audited.
 */
export function guard(agent: AgentConfig, ceilings: Capabilities, ctx: GuardContext) {
  const now = () => (ctx.deps.now ?? (() => new Date()))();
  const caps = agent.capabilities;

  async function audit(outcome: AuditEntry["outcome"], capability: AuditEntry["capability"], reason: string, target?: string) {
    try {
      await ctx.deps.audit({ at: now().toISOString(), agentId: agent.id, runId: ctx.runId, outcome, capability, reason, target });
    } catch {
      // An audit outage must never turn a denial into an allow, or crash the run.
    }
  }

  async function deny(capability: AuditEntry["capability"], reason: string, target?: string): Promise<never> {
    await audit("denied", capability, reason, target);
    throw new CapabilityDenied(capability, reason);
  }

  /** The grant, only if both the agent and the ceiling hold the key. */
  function grant<K extends CapabilityKey>(key: K): NonNullable<Capabilities[K]> | undefined {
    return caps[key] !== undefined && ceilings[key] !== undefined ? (caps[key] as NonNullable<Capabilities[K]>) : undefined;
  }

  async function assertActive(): Promise<void> {
    let paused: boolean;
    try {
      paused = await ctx.deps.isPaused(agent.id);
    } catch {
      paused = true; // fail closed
    }
    if (paused) await deny("paused", `${agent.name} is paused`);
  }

  async function need<K extends CapabilityKey>(key: K, target?: string): Promise<NonNullable<Capabilities[K]>> {
    await assertActive();
    const g = grant(key);
    if (!g) return deny(key, `${agent.name} does not have the ${key} capability`, target);
    return g;
  }

  function day(): string {
    return now().toISOString().slice(0, 10);
  }

  const api = {
    holds(key: CapabilityKey): boolean {
      return grant(key) !== undefined;
    },

    assertActive,

    async assertSlackChannel(channel: string): Promise<void> {
      const g = await need("slack.post", channel);
      const ceil = ceilings["slack.post"]!.channels;
      if (!g.channels.includes(channel) || !ceil.includes(channel)) {
        await deny("slack.post", `${agent.name} may not post in ${channel}`, channel);
      }
      await audit("allowed", "slack.post", "channel in scope", channel);
    },

    async assertEmailDomain(address: string): Promise<void> {
      const g = await need("email.send", address);
      const domain = emailDomain(address);
      if (!domain) return deny("email.send", "not a valid email address", address);
      if (!hostAllowed(domain, g.domains) || !hostAllowed(domain, ceilings["email.send"]!.domains)) {
        await deny("email.send", `${agent.name} may not email ${domain}`, domain);
      }
      await audit("allowed", "email.send", "domain in scope", domain);
    },

    async assertFetchUrl(raw: string): Promise<URL> {
      const g = await need("web.fetch", raw.slice(0, 200));
      const agentCheck = checkFetchUrl(raw, g.domains);
      if (!agentCheck.ok) return deny("web.fetch", agentCheck.reason, raw.slice(0, 200));
      const ceilCheck = checkFetchUrl(raw, ceilings["web.fetch"]!.domains);
      if (!ceilCheck.ok) return deny("web.fetch", ceilCheck.reason, raw.slice(0, 200));
      await audit("allowed", "web.fetch", "host in scope", agentCheck.url.hostname);
      return agentCheck.url;
    },

    /**
     * Fetch with redirects followed by hand: each hop is re-checked and must
     * stay on the original host.
     */
    async fetch(raw: string, init: { signal?: AbortSignal } = {}): Promise<Response> {
      const fetchImpl = ctx.deps.fetch ?? fetch;
      let url = await api.assertFetchUrl(raw);
      const host = url.hostname;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const res = await fetchImpl(url, { redirect: "manual", signal: init.signal, headers: { accept: "text/*, application/json, application/xml;q=0.9" } });
        if (res.status < 300 || res.status > 399) return res;
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) return deny("web.fetch", "redirect without a location", url.hostname);
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          return deny("web.fetch", "redirect to an invalid URL", url.hostname);
        }
        if (next.hostname !== host) return deny("web.fetch", `redirect from ${host} to another host (${next.hostname}) is not allowed`, next.hostname);
        url = await api.assertFetchUrl(next.toString());
      }
      return deny("web.fetch", "too many redirects", host);
    },

    async assertBrainSection(section: string): Promise<void> {
      await need("brain.read", section);
      if (!agent.brain.includes(section)) await deny("brain.read", `${agent.name} may not read the "${section}" brain section`, section);
    },

    async assertCapability(key: "email.draft" | "propose-change" | "console.post"): Promise<void> {
      await need(key);
      await audit("allowed", key, "capability held");
    },

    /** Count this run against today's limit. "duplicate" means the occurrence already ran. */
    async reserveRun(runId: string, dedupeKey: string): Promise<"ok" | "duplicate"> {
      const g = await need("runs");
      const maxPerDay = Math.min(g.maxPerDay, ceilings.runs!.maxPerDay);
      const r = await ctx.deps.ledger.reserveRun({ agentId: agent.id, runId, dedupeKey, maxPerDay, day: day() });
      if (r === "limit") return deny("runs", `${agent.name} already ran ${maxPerDay} time(s) today`);
      return r;
    },

    /** Reserve model spend against today's budget. */
    async reserveSpend(runId: string, usd: number): Promise<string> {
      const g = await need("spend");
      const usdPerDay = Math.min(g.usdPerDay, ceilings.spend!.usdPerDay);
      if (!(usd > 0) || usd > usdPerDay) return deny("spend", `a ${usd} USD reservation does not fit the ${usdPerDay} USD daily budget`);
      const r = await ctx.deps.ledger.reserveSpend({ agentId: agent.id, runId, usd, usdPerDay, day: day() });
      if (!r.ok) return deny("spend", `${agent.name} has used today's ${usdPerDay} USD budget`);
      return r.reservationId;
    },

    /** Effective (agent ∩ ceiling) daily limits, or null when either is missing. */
    limits(): { usdPerDay: number; runsPerDay: number } | null {
      const s = grant("spend"), r = grant("runs");
      if (!s || !r) return null;
      return { usdPerDay: Math.min(s.usdPerDay, ceilings.spend!.usdPerDay), runsPerDay: Math.min(r.maxPerDay, ceilings.runs!.maxPerDay) };
    },

    deny,
  };
  return api;
}
