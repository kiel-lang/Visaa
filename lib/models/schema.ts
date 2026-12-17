import { z } from "zod";

/**
 * Task types are owned by code. Agents declare one per model call; the routing
 * table (config/models.routing.json) maps each to ranked candidate models.
 * A routing table cannot invent a task type.
 */
export const TASKS = [
  "chat", //            free-form conversation with the owner
  "write.brand", //     on-brand long copy: product descriptions, emails, pages
  "write.short", //     short copy: subject lines, alt text, captions
  "extract", //         pull structured fields out of text or documents
  "classify", //        label, triage, yes/no
  "agent.tools", //     multi-step work with tool calls
  "vision", //          read images and screenshots
  "long-context", //    reason over very long inputs
  "review", //          advisory review of a proposed change
  "image", //           generate an image
  "decide", //          typed decisions (the router's own classifier)
] as const;

export const TaskSchema = z.enum(TASKS);
export type Task = z.infer<typeof TaskSchema>;

export const DIFFICULTIES = ["easy", "normal", "hard"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

/** Gateway model id: "provider/model", lowercase, as listed by /v1/models. */
export const ModelIdSchema = z
  .string()
  .regex(/^[a-z0-9-]+\/[a-z0-9.-]+$/, "expected provider/model");

/** What kind of model a task needs, matched against the catalog's `type`. */
export const ModelKindSchema = z.enum(["language", "image", "evaluation"]);

const TaskRouteSchema = z
  .object({
    description: z.string().min(1),
    kind: ModelKindSchema.default("language"),
    /** Catalog tags every candidate must carry, e.g. "tool-use", "vision". */
    requires: z.array(z.string().min(1)).default([]),
    /** Ranked candidates. The first is primary; the rest are gateway fallbacks. */
    candidates: z.array(ModelIdSchema).min(1),
    /** Optional stronger list used when the request is judged hard. */
    hardCandidates: z.array(ModelIdSchema).min(1).optional(),
    /** Optional cheaper list used when the request is judged easy. */
    easyCandidates: z.array(ModelIdSchema).min(1).optional(),
    /** Ceiling on output price, USD per million tokens. Absent = no ceiling. */
    maxUsdPerMOutput: z.number().positive().optional(),
  })
  .strict();

export type TaskRoute = z.infer<typeof TaskRouteSchema>;

export const RoutingTableSchema = z
  .object({
    version: z.literal(1),
    /** Where this table came from: hand-written defaults or an eval run. */
    source: z.enum(["initial-defaults", "eval"]),
    /** ISO date of the eval run that produced it, or null for defaults. */
    evaluatedAt: z.string().date().nullable(),
    /** Link to the published scorecard, when source is "eval". */
    scorecard: z.string().url().nullable(),
    tasks: z.record(TaskSchema, TaskRouteSchema),
  })
  .strict()
  .superRefine((table, ctx) => {
    for (const task of TASKS) {
      if (!table.tasks[task]) {
        ctx.addIssue({ code: "custom", path: ["tasks", task], message: `missing task "${task}"` });
      }
    }
    if (table.source === "eval" && (!table.evaluatedAt || !table.scorecard)) {
      ctx.addIssue({ code: "custom", path: ["source"], message: "an eval table needs evaluatedAt and scorecard" });
    }
  });

export type RoutingTable = z.infer<typeof RoutingTableSchema>;

/** Owner pins: always use this model first for a task. Lives in owner config. */
export const ModelPinsSchema = z.partialRecord(TaskSchema, ModelIdSchema);
export type ModelPins = z.infer<typeof ModelPinsSchema>;
