import { z } from "zod";
import { TaskSchema } from "../models/schema";

/**
 * Owner configuration schemas. Trusted code parses these; nothing in them is
 * ever executed. Every object is strict: an unknown key is a parse error,
 * which the change classifier treats as "developer" (fail closed).
 */

export const AgentIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/);

/** Lowercase domain; "*.example.com" means subdomains of it (not the domain itself). */
const domain = z
  .string()
  .regex(/^(\*\.)?(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "lowercase domain or *.domain, no scheme or path");
const slackChannel = z.string().regex(/^#[a-z0-9][a-z0-9_-]{0,79}$/, "#channel-name");
const usd = z.number().min(0).max(10_000);
const perDay = z.number().int().min(0).max(10_000);

const unique = <T extends z.ZodTypeAny>(item: T) =>
  z.array(item).refine((xs) => new Set(xs).size === xs.length, "duplicates are not allowed");

/** Capabilities an agent may hold. Keys are tool families; values scope them. */
export const CapabilitiesSchema = z
  .object({
    "slack.post": z.object({ channels: unique(slackChannel).min(1) }).strict(),
    "email.draft": z.object({}).strict(),
    "email.send": z.object({ domains: unique(domain).min(1) }).strict(),
    "web.fetch": z.object({ domains: unique(domain).min(1) }).strict(),
    "console.post": z.object({}).strict(),
    "brain.read": z.object({}).strict(),
    "propose-change": z.object({}).strict(),
    spend: z.object({ usdPerDay: usd }).strict(),
    runs: z.object({ maxPerDay: perDay }).strict(),
  })
  .partial()
  .strict();
export type Capabilities = z.infer<typeof CapabilitiesSchema>;
export type CapabilityKey = keyof Capabilities;
export const CAPABILITY_KEYS = Object.keys(CapabilitiesSchema.shape) as CapabilityKey[];

/** Capabilities that let an agent affect the world outside VISAAA. */
export const EXTERNAL_CAPABILITIES: readonly CapabilityKey[] = ["slack.post", "email.send", "web.fetch"];

export const TriggerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("chat") }).strict(),
  z
    .object({
      type: z.literal("schedule"),
      /** Five-field cron. */
      cron: z.string().regex(/^(\S+\s+){4}\S+$/),
      timezone: z.string().regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/).default("UTC"),
    })
    .strict(),
  z
    .object({
      type: z.literal("event"),
      event: z.enum(["email.received", "webhook.received", "store.order", "store.review"]),
    })
    .strict(),
]);
export type Trigger = z.infer<typeof TriggerSchema>;

/** Events that come from outside and are therefore untrusted input. */
export const UNTRUSTED_EVENTS = new Set(["email.received", "webhook.received", "store.order", "store.review"]);

export const AgentConfigSchema = z
  .object({
    id: AgentIdSchema,
    name: z.string().min(1).max(80),
    purpose: z.string().min(1).max(500),
    task: TaskSchema,
    trigger: TriggerSchema,
    playbook: AgentIdSchema.optional(),
    brain: unique(z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/)).default([]),
    capabilities: CapabilitiesSchema.default({}),
    enabled: z.boolean().default(true),
  })
  .strict()
  .superRefine((a, ctx) => {
    // Agents that read untrusted input may never change their own configuration.
    if (a.trigger.type === "event" && UNTRUSTED_EVENTS.has(a.trigger.event) && a.capabilities["propose-change"]) {
      ctx.addIssue({ code: "custom", path: ["capabilities", "propose-change"], message: "externally triggered agents cannot propose changes" });
    }
    // An agent with web.fetch may hold propose-change: any run that fetches is tainted,
    // so its proposals always need the owner's OK (enforced in lib/agents/run.ts + classifier).
    // Note: agents without spend and runs limits parse, but the runtime refuses to run them.
  });
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

/** Install-wide ceilings. An agent's capabilities must fit inside these. */
export const PermissionsSchema = z
  .object({
    version: z.literal(1),
    ceilings: CapabilitiesSchema,
  })
  .strict();
export type Permissions = z.infer<typeof PermissionsSchema>;

export const PacksSchema = z
  .object({ version: z.literal(1), enabled: unique(z.string().regex(/^[a-z0-9-]{1,32}$/)) })
  .strict();
export type Packs = z.infer<typeof PacksSchema>;

export const TelemetryConfigSchema = z
  .object({ version: z.literal(1), level: z.enum(["off", "health", "routing"]) })
  .strict();
export type TelemetryConfig = z.infer<typeof TelemetryConfigSchema>;

export const PlaybookFrontMatterSchema = z
  .object({ id: AgentIdSchema, title: z.string().min(1).max(120) })
  .strict();

/**
 * Exact paths owner configuration may live at. Anything else is upstream code.
 * Patterns are anchored and only allow flat files with safe names.
 */
export const OWNER_CONFIG_PATHS: readonly { kind: OwnerConfigKind; pattern: RegExp }[] = [
  { kind: "agent", pattern: /^agents\/[a-z0-9][a-z0-9-]{0,47}\.yaml$/ },
  { kind: "playbook", pattern: /^playbooks\/[a-z0-9][a-z0-9-]{0,47}\.md$/ },
  { kind: "permissions", pattern: /^visaaa\.permissions\.json$/ },
  { kind: "packs", pattern: /^visaaa\.packs\.json$/ },
  { kind: "telemetry", pattern: /^visaaa\.telemetry\.json$/ },
];
export type OwnerConfigKind = "agent" | "playbook" | "permissions" | "packs" | "telemetry";

export function ownerConfigKind(path: string): OwnerConfigKind | null {
  return OWNER_CONFIG_PATHS.find((p) => p.pattern.test(path))?.kind ?? null;
}
