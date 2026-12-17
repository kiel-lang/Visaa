import { describe, expect, it } from "vitest";
import { HealthReportSchema, TelemetryPayloadSchema, type HealthReport } from "../lib/telemetry/schema";
import { buildPayload, effectiveLevel } from "../lib/telemetry/settings";

const health: HealthReport = {
  schemaVersion: 1,
  installId: "0b8f3a52-6f0e-4c1e-9a43-2b7d9c1e5f10",
  visaaaVersion: "0.1.0",
  day: "2026-12-12",
  packs: ["shopify"],
  doctor: { "inngest-sync": "ok", "github-ruleset": "fail" },
  errors: [{ code: "SLACK_RATE_LIMITED", count: 3 }],
  runs: { total: 42, failed: 1 },
  changes: { auto: 5, ownerTap: 2, developer: 0, rejected: 1, restored: 0 },
  models: [
    { task: "write.brand", model: "anthropic/claude-sonnet-5.5", calls: 10, failed: 0, inputTokens: 5000, outputTokens: 900, usd: 0.02, p50Ms: 2100 },
  ],
};

describe("effectiveLevel", () => {
  it("defaults to off for missing or invalid config", () => {
    expect(effectiveLevel(undefined, {})).toBe("off");
    expect(effectiveLevel("everything", {})).toBe("off");
  });
  it("honours the configured level", () => {
    expect(effectiveLevel("routing", {})).toBe("routing");
  });
  it("lets the environment turn telemetry off but never on", () => {
    expect(effectiveLevel("routing", { VISAAA_TELEMETRY: "off" })).toBe("off");
    expect(effectiveLevel("health", { VISAAA_TELEMETRY: "FALSE" })).toBe("off");
    expect(effectiveLevel("health", { DO_NOT_TRACK: "1" })).toBe("off");
    expect(effectiveLevel("off", { VISAAA_TELEMETRY: "routing" })).toBe("off");
    expect(effectiveLevel("health", { VISAAA_TELEMETRY: "routing" })).toBe("health");
  });
});

describe("payload schema refuses content", () => {
  const variants: [string, unknown][] = [
    ["an extra field (prompt)", { ...health, prompt: "write me an email" }],
    ["free text in an error code", { ...health, errors: [{ code: "Failed for jane@example.com", count: 1 }] }],
    ["a URL as a pack name", { ...health, packs: ["https://shop.example.com"] }],
    ["a non-random install id", { ...health, installId: "acme-store" }],
    ["text in a model id", { ...health, models: [{ ...health.models[0], model: "write a poem for Acme" }] }],
    ["an unknown task", { ...health, models: [{ ...health.models[0], task: "secret-project" }] }],
    ["extra fields on model usage", { ...health, models: [{ ...health.models[0], output: "hello" }] }],
  ];
  for (const [name, value] of variants) {
    it(`rejects ${name}`, () => {
      expect(HealthReportSchema.safeParse(value).success).toBe(false);
    });
  }
  it("accepts a well-formed report", () => {
    expect(HealthReportSchema.safeParse(health).success).toBe(true);
  });
});

describe("buildPayload", () => {
  const routing = [{ task: "write.brand" as const, model: "anthropic/claude-sonnet-5.5", approved: 3, rejected: 1, edited: 1, retried: 0 }];

  it("sends nothing when off", () => {
    expect(buildPayload({ level: "off", health, routing })).toBeNull();
  });
  it("drops routing outcomes at the health level", () => {
    expect(buildPayload({ level: "health", health, routing })).toEqual({ level: "health", health });
  });
  it("includes routing outcomes at the routing level", () => {
    expect(buildPayload({ level: "routing", health, routing })?.routing).toEqual(routing);
  });
  it("fails closed on an invalid report", () => {
    expect(buildPayload({ level: "health", health: { ...health, installId: "nope" } })).toBeNull();
  });
  it("schema rejects routing outcomes on a health-level payload", () => {
    expect(TelemetryPayloadSchema.safeParse({ level: "health", health, routing }).success).toBe(false);
  });
});
