import { parseOwnerConfig } from "../config/parse";
import {
  ownerConfigKind,
  type AgentConfig,
  type Capabilities,
  type OwnerConfigKind,
  type Packs,
  type Permissions,
  type TelemetryConfig,
} from "../config/schemas";
import type { ChangedFile, ChangeInput, Lane, LaneDecision } from "./types";

/**
 * Decide which lane a proposed change takes. Pure, deterministic, default deny.
 *
 *   developer  anything that is not a clean, parseable owner-config change
 *   owner      owner config that widens what an agent can do, or is tainted
 *   auto       owner config that keeps or narrows scope, untainted
 *
 * Reasons are plain language for the change card. Developer reasons come
 * first, then owner reasons, then auto notes.
 */
export const POLICY_VERSION = "1";

const REGULAR = "100644";
/** Capabilities that cap usage: removing one lifts the cap, so it widens. */
const LIMIT_KEYS = ["spend", "runs"] as const;
const TELEMETRY_ORDER = { off: 0, health: 1, routing: 2 } as const;

type Finding = { lane: Lane; reason: string };

export function classifyChange(input: ChangeInput): LaneDecision {
  const findings: Finding[] = [];
  const dev = (reason: string) => findings.push({ lane: "developer", reason });
  const owner = (reason: string) => findings.push({ lane: "owner", reason });

  if (input.files.length === 0) {
    return { lane: "developer", reasons: ["The change has no files, so there is nothing to approve."] };
  }

  const seen = new Set<string>();
  for (const f of input.files) {
    for (const p of [f.path, f.previousPath].filter((x): x is string => x !== undefined)) {
      if (seen.has(p)) dev(`"${p}" appears more than once in the change.`);
      seen.add(p);
    }
  }

  // Permissions in force after this change: the changed file if present, else base.
  const permsFile = input.files.find((f) => f.path === "visaaa.permissions.json" || f.previousPath === "visaaa.permissions.json");
  const permsText = permsFile ? permsFile.after : input.basePermissions;
  const ceilings = permsText === null ? null : parsedOrNull<Permissions>("permissions", permsText, "visaaa.permissions.json")?.ceilings ?? null;

  for (const f of input.files) {
    const kind = structuralCheck(f, dev);
    if (!kind) continue;
    if (kind === "permissions" && f.before !== input.basePermissions) {
      // Compare with main's copy and with what the diff claims; the stricter wins.
      classifyConfigFile({ ...f, before: input.basePermissions }, kind, ceilings, dev, owner);
    }
    classifyConfigFile(f, kind, ceilings, dev, owner);
  }

  if (input.tainted) {
    owner("This change was proposed while the agent was handling outside input (an email, a webhook or a web page), so it needs your OK.");
  }

  const lane: Lane = findings.some((x) => x.lane === "developer")
    ? "developer"
    : findings.some((x) => x.lane === "owner")
      ? "owner"
      : "auto";

  const reasons = [
    ...findings.filter((x) => x.lane === "developer"),
    ...findings.filter((x) => x.lane === "owner"),
  ].map((x) => x.reason);
  if (lane === "auto") reasons.push("Only agent settings changed, and nothing can do more than before.");
  return { lane, reasons: dedupe(reasons) };
}

/** Path, mode and shape checks. Returns the config kind, or null if it failed. */
function structuralCheck(f: ChangedFile, dev: (r: string) => void): OwnerConfigKind | null {
  const kind = ownerConfigKind(f.path);
  if (!kind) {
    dev(`"${f.path}" is not an agent setting file, so it counts as code.`);
    return null;
  }
  if (f.status === "renamed" || f.status === "copied") {
    const prevKind = f.previousPath === undefined ? null : ownerConfigKind(f.previousPath);
    if (prevKind !== kind) {
      dev(`"${f.path}" was ${f.status} from "${f.previousPath ?? "an unknown path"}", which is not the same kind of setting file.`);
      return null;
    }
  }
  if (f.binary) {
    dev(`"${f.path}" is binary.`);
    return null;
  }
  if (f.mode !== REGULAR || (f.previousMode !== undefined && f.previousMode !== REGULAR)) {
    dev(`"${f.path}" is not a plain file (mode ${f.previousMode ? `${f.previousMode} → ` : ""}${f.mode}).`);
    return null;
  }
  if (!["added", "modified", "removed", "renamed", "copied"].includes(f.status)) {
    dev(`"${f.path}" has an unknown change type.`);
    return null;
  }
  if ((f.status === "added" || f.status === "copied") && f.before !== null) {
    dev(`"${f.path}" is marked new but already has contents.`);
    return null;
  }
  const expectAfter = f.status !== "removed";
  const expectBefore = f.status === "modified" || f.status === "removed" || f.status === "renamed";
  if (expectAfter !== (f.after !== null) || (expectBefore && f.before === null)) {
    dev(`"${f.path}" has contents that don't match its change type (${f.status}).`);
    return null;
  }
  return kind;
}

function classifyConfigFile(
  f: ChangedFile,
  kind: OwnerConfigKind,
  ceilings: Capabilities | null,
  dev: (r: string) => void,
  owner: (r: string) => void,
) {
  const beforePath = f.previousPath ?? f.path;
  let before: unknown = null;
  if (f.before !== null && f.status !== "added" && f.status !== "copied") {
    const r = parseOwnerConfig(kind, f.before, beforePath);
    if (!r.ok) {
      owner(`The current "${beforePath}" doesn't parse, so this change can't be compared with it: ${r.error}`);
    } else {
      before = r.value;
    }
  }

  if (f.status === "removed") {
    if (kind === "agent" || kind === "playbook") return; // removing an agent or playbook only narrows
    dev(`Removing "${f.path}" takes away install-wide limits; a developer has to do that.`);
    return;
  }

  const r = parseOwnerConfig(kind, f.after as string, f.path);
  if (!r.ok) {
    dev(`"${f.path}" is not valid: ${r.error}`);
    return;
  }
  const after = r.value;

  if (f.status === "renamed" && beforePath !== f.path && kind === "agent") {
    owner(`Agent file renamed from "${beforePath}" to "${f.path}"; it counts as a new agent.`);
    before = null;
  }

  switch (kind) {
    case "agent":
      return agentChange(f.path, before as AgentConfig | null, after as AgentConfig, ceilings, dev, owner);
    case "permissions": {
      for (const w of widening((before as Permissions | null)?.ceilings ?? {}, (after as Permissions).ceilings)) {
        owner(`Install-wide limit raised: ${w}.`);
      }
      return;
    }
    case "packs": {
      const was = new Set((before as Packs | null)?.enabled ?? []);
      for (const p of (after as Packs).enabled) if (!was.has(p)) owner(`Turns on the "${p}" pack.`);
      return;
    }
    case "telemetry": {
      const was = (before as TelemetryConfig | null)?.level ?? "off";
      const now = (after as TelemetryConfig).level;
      if (TELEMETRY_ORDER[now] > TELEMETRY_ORDER[was]) owner(`Raises telemetry from "${was}" to "${now}" (see DATA.md).`);
      return;
    }
    case "playbook":
      return; // instructions only; capabilities are enforced at runtime
  }
}

function agentChange(
  path: string,
  before: AgentConfig | null,
  after: AgentConfig,
  ceilings: Capabilities | null,
  dev: (r: string) => void,
  owner: (r: string) => void,
) {
  const name = `"${after.name}" (${path})`;

  if (ceilings === null) {
    dev(`There are no valid install-wide limits (visaaa.permissions.json), so ${name} can't be checked.`);
  } else {
    for (const v of exceeds(after.capabilities, ceilings)) dev(`${name} asks for more than the install allows: ${v}.`);
  }

  if (!before) {
    owner(`Adds a new agent, ${name}${after.enabled ? "" : " (switched off for now)"}.`);
    for (const w of widening({}, after.capabilities)) owner(`${name} would be able to ${w}.`);
    return;
  }

  if (!after.enabled) return; // a disabled agent can't act; disabling only narrows

  if (!before.enabled) owner(`Turns ${name} back on.`);

  for (const w of widening(before.capabilities, after.capabilities)) owner(`${name} gains: ${w}.`);

  const bt = before.trigger;
  const at = after.trigger;
  if (bt.type !== at.type || (bt.type === "event" && at.type === "event" && bt.event !== at.event)) {
    owner(`${name} would start on ${describeTrigger(at)} instead of ${describeTrigger(bt)}.`);
  }

  if (bt.type === "schedule" && at.type === "schedule" && (bt.cron !== at.cron || bt.timezone !== at.timezone)) {
    owner(`${name} would run on a new schedule (${at.cron}, ${at.timezone}).`);
  }

  const brainBefore = new Set(before.brain);
  const added = after.brain.filter((b) => !brainBefore.has(b));
  if (added.length) owner(`${name} can read more business info: ${added.join(", ")}.`);
}

/** Human-readable list of ways `after` exceeds `before`. */
export function widening(before: Capabilities, after: Capabilities): string[] {
  const out: string[] = [];
  for (const limit of LIMIT_KEYS) {
    if (before[limit] && !after[limit]) out.push(`no ${limit} limit any more (it was ${describeCap(limit, before[limit] as Record<string, unknown>)})`);
  }
  for (const key of Object.keys(after) as (keyof Capabilities)[]) {
    const b = before[key] as Record<string, unknown> | undefined;
    const a = after[key] as Record<string, unknown>;
    if (!b) {
      out.push(`new permission ${describeCap(key, a)}`);
      continue;
    }
    for (const field of Object.keys(a)) {
      const av = a[field];
      const bv = b[field];
      if (Array.isArray(av)) {
        const was = new Set(Array.isArray(bv) ? bv : []);
        const added = av.filter((x) => !was.has(x));
        if (added.length) out.push(`${key} adds ${added.join(", ")}`);
      } else if (typeof av === "number" && (typeof bv !== "number" || av > bv)) {
        out.push(`${key} ${field} goes from ${typeof bv === "number" ? bv : "unset"} to ${av}`);
      }
    }
  }
  return out;
}

/** Ways an agent's capabilities fall outside the install ceilings. */
export function exceeds(caps: Capabilities, ceilings: Capabilities): string[] {
  const out: string[] = [];
  for (const key of Object.keys(caps) as (keyof Capabilities)[]) {
    const c = ceilings[key] as Record<string, unknown> | undefined;
    const a = caps[key] as Record<string, unknown>;
    if (!c) {
      out.push(`${key} is not allowed at all`);
      continue;
    }
    for (const field of Object.keys(a)) {
      const av = a[field];
      const cv = c[field];
      if (Array.isArray(av)) {
        const allowed = new Set(Array.isArray(cv) ? cv : []);
        const extra = av.filter((x) => !allowed.has(x));
        if (extra.length) out.push(`${key} ${extra.join(", ")}`);
      } else if (typeof av === "number" && (typeof cv !== "number" || av > cv)) {
        out.push(`${key} ${field} ${av} (limit ${typeof cv === "number" ? cv : "none"})`);
      }
    }
  }
  return out;
}

function describeCap(key: string, v: Record<string, unknown>): string {
  const scope = Object.entries(v)
    .map(([k, x]) => (Array.isArray(x) ? `${k}: ${x.join(", ")}` : `${k}: ${String(x)}`))
    .join("; ");
  return scope ? `${key} (${scope})` : key;
}

function describeTrigger(t: AgentConfig["trigger"]): string {
  return t.type === "event" ? `the "${t.event}" event` : t.type === "schedule" ? "a schedule" : "chat";
}

function parsedOrNull<T>(kind: OwnerConfigKind, text: string, path: string): T | null {
  const r = parseOwnerConfig(kind, text, path);
  return r.ok ? (r.value as T) : null;
}

function dedupe(xs: string[]): string[] {
  return [...new Set(xs)];
}
