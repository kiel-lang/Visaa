import { z } from "zod";
import { TaskSchema } from "../models/schema";

/**
 * The complete, public shape of what a VISAAA install may send upstream.
 * Every object is strict and every string is pattern-constrained, so free
 * text (prompts, outputs, names, emails, URLs) cannot fit anywhere.
 * See DATA.md. Changing this file changes what owners agreed to: it needs a
 * maintainer review and a schemaVersion bump.
 */

export const TELEMETRY_LEVELS = ["off", "health", "routing"] as const;
export const TelemetryLevelSchema = z.enum(TELEMETRY_LEVELS);
export type TelemetryLevel = z.infer<typeof TelemetryLevelSchema>;

const count = z.number().int().min(0).max(10_000_000);
const slug = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,47}$/);
const code = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const modelId = z.string().regex(/^[a-z0-9-]{1,32}\/[a-z0-9.-]{1,64}$/);

const ModelUsageSchema = z
  .object({
    task: TaskSchema,
    model: modelId,
    calls: count,
    failed: count,
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    usd: z.number().min(0).max(1_000_000),
    p50Ms: z.number().int().min(0).max(3_600_000),
  })
  .strict();

export const HealthReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    /** Random per install. Not derived from any account, repo, store or URL. */
    installId: z.uuid(),
    visaaaVersion: z.string().regex(/^\d+\.\d+\.\d+(-[a-z0-9.]{1,20})?$/),
    /** UTC day the report covers. */
    day: z.iso.date(),
    packs: z.array(slug).max(50),
    doctor: z.record(slug, z.enum(["ok", "fail", "skip"])),
    errors: z.array(z.object({ code, count }).strict()).max(200),
    runs: z.object({ total: count, failed: count }).strict(),
    changes: z
      .object({ auto: count, ownerTap: count, developer: count, rejected: count, restored: count })
      .strict(),
    models: z.array(ModelUsageSchema).max(200),
  })
  .strict();
export type HealthReport = z.infer<typeof HealthReportSchema>;

/** Outcome signals per task and model. Feeds the public model evals. */
const RoutingOutcomeSchema = z
  .object({
    task: TaskSchema,
    model: modelId,
    approved: count,
    rejected: count,
    edited: count,
    retried: count,
  })
  .strict();

export const TelemetryPayloadSchema = z
  .object({
    level: z.enum(["health", "routing"]),
    health: HealthReportSchema,
    routing: z.array(RoutingOutcomeSchema).max(200).optional(),
  })
  .strict()
  .refine((p) => p.level === "routing" || p.routing === undefined, {
    message: "routing outcomes are only sent at the routing level",
    path: ["routing"],
  });
export type TelemetryPayload = z.infer<typeof TelemetryPayloadSchema>;
