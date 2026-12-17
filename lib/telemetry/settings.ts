import { TelemetryLevelSchema, TelemetryPayloadSchema, type HealthReport, type TelemetryLevel, type TelemetryPayload } from "./schema";

/**
 * Effective telemetry level.
 * - The owner's config (visaaa.telemetry.json, changed only via owner tap) sets
 *   the ceiling. Missing or invalid config means "off".
 * - Environment can only turn it off: VISAAA_TELEMETRY=off|0|false or
 *   DO_NOT_TRACK=1. Environment can never turn it on or raise it.
 */
export function effectiveLevel(configured: unknown, env: Record<string, string | undefined>): TelemetryLevel {
  const parsed = TelemetryLevelSchema.safeParse(configured);
  if (!parsed.success) return "off";
  const kill = (env.VISAAA_TELEMETRY ?? "").trim().toLowerCase();
  if (["off", "0", "false", "no"].includes(kill)) return "off";
  if ((env.DO_NOT_TRACK ?? "").trim() === "1") return "off";
  return parsed.data;
}

/**
 * Build the exact payload to send, or null when nothing may be sent.
 * Routing outcomes are dropped below the routing level. The result is
 * validated against the public schema, so a caller bug fails closed.
 */
export function buildPayload(args: {
  level: TelemetryLevel;
  health: HealthReport;
  routing?: TelemetryPayload["routing"];
}): TelemetryPayload | null {
  if (args.level === "off") return null;
  const payload = {
    level: args.level,
    health: args.health,
    ...(args.level === "routing" && args.routing ? { routing: args.routing } : {}),
  };
  const result = TelemetryPayloadSchema.safeParse(payload);
  return result.success ? result.data : null;
}
