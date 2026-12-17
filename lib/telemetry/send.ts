import "server-only";
import type { Inngest } from "inngest";
import { z } from "zod";
import pkg from "@/package.json";
import { parseOwnerConfig } from "@/lib/config/parse";
import { nodeFs, type ConfigFs } from "@/lib/agents/load";
import { withRole, type Tx } from "@/lib/db";
import { TASKS } from "@/lib/models/schema";
import type { HealthReport, TelemetryLevel, TelemetryPayload } from "./schema";
import { buildPayload, effectiveLevel } from "./settings";

/**
 * Daily telemetry sender. See DATA.md.
 *
 * Off is the default and means nothing at all happens: no database read, no
 * log line, no network. When the owner turned it on, the payload is built only
 * from local aggregates (identifiers, counts, costs), validated against the
 * public schema by buildPayload (which fails closed), written to the install's
 * own log in full, and then POSTed to VISAAA_TELEMETRY_URL if one is set.
 */

// TODO(telemetry collector): set the public collector URL here once it exists.
// Until then nothing is sent unless VISAAA_TELEMETRY_URL is set explicitly.
export const DEFAULT_COLLECTOR_URL: string | undefined = undefined;

const TELEMETRY_FILE = "visaaa.telemetry.json";
const PACKS_FILE = "visaaa.packs.json";

/** The owner's configured level from visaaa.telemetry.json, or undefined (= off). */
export function configuredLevel(fs: ConfigFs): TelemetryLevel | undefined {
  const text = fs.read(TELEMETRY_FILE);
  if (text === null) return undefined;
  const parsed = parseOwnerConfig("telemetry", text, TELEMETRY_FILE);
  return parsed.ok ? (parsed.value as { level: TelemetryLevel }).level : undefined;
}

function enabledPacks(fs: ConfigFs): string[] {
  const text = fs.read(PACKS_FILE);
  if (text === null) return [];
  const parsed = parseOwnerConfig("packs", text, PACKS_FILE);
  return parsed.ok ? (parsed.value as { enabled: string[] }).enabled : [];
}

const Day = z.iso.date();
const big = z.union([z.string(), z.number(), z.bigint()]).transform((v) => Math.min(Number(v), 10_000_000));
const money = z.union([z.string(), z.number()]).transform((v) => Math.round(Number(v) * 1e6) / 1e6);
const UsageRow = z.object({
  task: z.enum(TASKS),
  model: z.string(),
  calls: big,
  failed: big,
  input_tokens: z.union([z.string(), z.number()]).transform(Number),
  output_tokens: z.union([z.string(), z.number()]).transform(Number),
  usd: money,
  p50_ms: z.number().int().nullable().transform((v) => v ?? 0),
  approved: big,
  rejected: big,
  edited: big,
  retried: big,
});

/** UTC calendar day, YYYY-MM-DD. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export type Collected = { health: HealthReport; routing: NonNullable<TelemetryPayload["routing"]> } | null;

/**
 * Read one UTC day of local aggregates. Runs as visaaa_control (installation is
 * control-only). Returns null when there is no installation row yet.
 */
export async function collect(tx: Tx, day: string, packs: string[]): Promise<Collected> {
  Day.parse(day);
  const [inst] = await tx`SELECT install_id FROM installation WHERE id = 1`;
  if (!inst) return null;

  const [runs] = await tx`
    SELECT count(*) AS total, count(*) FILTER (WHERE status = 'failed') AS failed
    FROM agent_runs WHERE created_at >= ${day}::date AND created_at < ${day}::date + 1`;
  const errors = await tx`
    SELECT error_code AS code, count(*) AS count
    FROM agent_runs
    WHERE error_code IS NOT NULL AND created_at >= ${day}::date AND created_at < ${day}::date + 1
    GROUP BY error_code ORDER BY count(*) DESC, error_code LIMIT 200`;
  const [changes] = await tx`
    SELECT
      count(*) FILTER (WHERE kind = 'merged' AND lane = 'auto')      AS auto,
      count(*) FILTER (WHERE kind = 'approved' AND lane = 'owner')   AS owner_tap,
      count(*) FILTER (WHERE kind = 'merged' AND lane = 'developer') AS developer,
      count(*) FILTER (WHERE kind = 'rejected')                     AS rejected,
      count(*) FILTER (WHERE kind = 'restored')                     AS restored
    FROM change_events WHERE at >= ${day}::date AND at < ${day}::date + 1`;
  const usage = await tx`
    SELECT task, model, calls, failed, input_tokens, output_tokens, usd, p50_ms, approved, rejected, edited, retried
    FROM telemetry_daily WHERE day = ${day}::date ORDER BY task, model LIMIT 200`;

  // Task names in telemetry_daily are only format-checked by the database;
  // anything not in the code-owned task list is dropped, never sent.
  const rows = usage.flatMap((r) => {
    const row = UsageRow.safeParse(r);
    return row.success ? [row.data] : [];
  });

  const health: HealthReport = {
    schemaVersion: 1,
    installId: String(inst.install_id),
    visaaaVersion: pkg.version,
    day,
    packs,
    // TODO(doctor): include doctor check results once checks are persisted.
    doctor: {},
    errors: errors.map((e) => ({ code: String(e.code), count: big.parse(e.count) })),
    runs: { total: big.parse(runs.total), failed: big.parse(runs.failed) },
    changes: {
      auto: big.parse(changes.auto),
      ownerTap: big.parse(changes.owner_tap),
      developer: big.parse(changes.developer),
      rejected: big.parse(changes.rejected),
      restored: big.parse(changes.restored),
    },
    models: rows.map((r) => ({
      task: r.task,
      model: r.model,
      calls: r.calls,
      failed: r.failed,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      usd: r.usd,
      p50Ms: r.p50_ms,
    })),
  };
  const routing = rows.map((r) => ({
    task: r.task,
    model: r.model,
    approved: r.approved,
    rejected: r.rejected,
    edited: r.edited,
    retried: r.retried,
  }));
  return { health, routing };
}

export type Env = Record<string, string | undefined>;

export type Prepared =
  | { status: "off" }
  | { status: "no-installation"; level: TelemetryLevel }
  | { status: "invalid"; level: TelemetryLevel }
  | { status: "ready"; level: TelemetryLevel; payload: TelemetryPayload };

/**
 * Build the exact payload for one day, or say why there is none. When the
 * effective level is off this returns before touching the database.
 * `levelOverride` exists only for the console preview, and can only show
 * what a level would send; it never sends.
 */
export async function preparePayload(args: {
  day: string;
  env: Env;
  fs?: ConfigFs;
  levelOverride?: Exclude<TelemetryLevel, "off">;
}): Promise<Prepared> {
  const fs = args.fs ?? nodeFs(process.cwd());
  const level = args.levelOverride ?? effectiveLevel(configuredLevel(fs), args.env);
  if (level === "off") return { status: "off" };
  const packs = enabledPacks(fs);
  const collected = await withRole("visaaa_control", (tx) => collect(tx, args.day, packs));
  if (!collected) return { status: "no-installation", level };
  const payload = buildPayload({ level, health: collected.health, routing: collected.routing });
  return payload ? { status: "ready", level, payload } : { status: "invalid", level };
}

const CollectorUrl = z.url({ protocol: /^https$/ });

export type SendResult =
  | { sent: false; reason: "off" | "no-installation" | "invalid" | "no-collector" }
  | { sent: true; status: number };

/** Prepare, log the full payload, and POST it when a collector URL is configured. */
export async function sendTelemetry(args: {
  day: string;
  env: Env;
  fs?: ConfigFs;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}): Promise<SendResult> {
  const log = args.log ?? ((l: string) => console.log(l));
  const prepared = await preparePayload({ day: args.day, env: args.env, fs: args.fs });
  if (prepared.status === "off") return { sent: false, reason: "off" };
  if (prepared.status === "no-installation") return { sent: false, reason: "no-installation" };
  if (prepared.status === "invalid") {
    log("[visaaa] telemetry: payload did not match the public schema; nothing sent");
    return { sent: false, reason: "invalid" };
  }
  // The payload holds only schema-checked identifiers and counts: no secrets by construction.
  log(`[visaaa] telemetry payload ${JSON.stringify(prepared.payload)}`);

  const url = CollectorUrl.safeParse(args.env.VISAAA_TELEMETRY_URL ?? DEFAULT_COLLECTOR_URL);
  if (!url.success) {
    log("[visaaa] telemetry: no collector URL configured (VISAAA_TELEMETRY_URL); not sent");
    return { sent: false, reason: "no-collector" };
  }
  const res = await (args.fetchImpl ?? fetch)(url.data, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(prepared.payload),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`telemetry collector answered HTTP ${res.status}`);
  log(`[visaaa] telemetry: sent for ${args.day} (HTTP ${res.status})`);
  return { sent: true, status: res.status };
}

/** Daily at 03:17 UTC, for the previous full UTC day. Registered in lib/inngest.ts. */
export function createTelemetryFunction(client: Inngest) {
  return client.createFunction(
    { id: "telemetry-daily", name: "Telemetry (daily, opt-in)", triggers: [{ cron: "TZ=UTC 17 3 * * *" }], retries: 2, concurrency: { limit: 1 } },
    async ({ step }) => {
      const day = await step.run("pick-day", () => utcDay(new Date(Date.now() - 24 * 60 * 60 * 1000)));
      return step.run("send", () => sendTelemetry({ day, env: process.env }));
    },
  );
}
