import { describe, expect, it } from "vitest";
import raw from "../config/models.routing.json";
import { checkRoutingTable, perMillion, type CatalogEntry } from "../lib/models/catalog";
import { routeFromDecision, classifyChat } from "../lib/models/classify";
import { resolveModel } from "../lib/models/router";
import { RoutingTableSchema, TASKS, type RoutingTable } from "../lib/models/schema";

const table = RoutingTableSchema.parse(raw);

describe("routing table", () => {
  it("ships a valid table covering every task", () => {
    for (const t of TASKS) expect(table.tasks[t]).toBeDefined();
  });

  it("rejects a table missing a task", () => {
    const tasks: Record<string, unknown> = { ...table.tasks };
    delete tasks.chat;
    expect(RoutingTableSchema.safeParse({ ...table, tasks }).success).toBe(false);
  });

  it("rejects unknown task types", () => {
    const bad = { ...table, tasks: { ...table.tasks, "write.poetry": table.tasks.chat } };
    expect(RoutingTableSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects an eval table without a scorecard", () => {
    expect(RoutingTableSchema.safeParse({ ...table, source: "eval", evaluatedAt: "2026-12-01" }).success).toBe(false);
  });

  it("rejects malformed model ids", () => {
    const bad = structuredClone(raw) as { tasks: { chat: { candidates: string[] } } };
    bad.tasks.chat.candidates = ["claude-sonnet"];
    expect(RoutingTableSchema.safeParse(bad).success).toBe(false);
  });
});

describe("resolveModel", () => {
  it("uses normal candidates with the rest as fallbacks", () => {
    const r = resolveModel({ table, task: "write.brand" });
    expect(r.model).toBe(table.tasks["write.brand"].candidates[0]);
    expect(r.fallbacks).toEqual(table.tasks["write.brand"].candidates.slice(1));
    expect(r.providerOptions.gateway.models).toEqual(r.fallbacks);
  });

  it("puts hard candidates first, then normal as fallbacks, deduped", () => {
    const r = resolveModel({ table, task: "chat", difficulty: "hard" });
    expect(r.model).toBe(table.tasks.chat.hardCandidates![0]);
    const all = [r.model, ...r.fallbacks];
    expect(new Set(all).size).toBe(all.length);
    expect(all).toEqual(expect.arrayContaining(table.tasks.chat.candidates));
  });

  it("falls back to normal candidates when a task has no difficulty list", () => {
    expect(resolveModel({ table, task: "classify", difficulty: "hard" }).model).toBe(table.tasks.classify.candidates[0]);
  });

  it("puts an owner pin first", () => {
    const r = resolveModel({ table, task: "write.brand", pins: { "write.brand": "google/gemini-4-neon" } });
    expect(r.model).toBe("google/gemini-4-neon");
    expect(r.pinned).toBe(true);
    expect(r.fallbacks[0]).toBe(table.tasks["write.brand"].candidates[0]);
  });
});

describe("routeFromDecision", () => {
  it("maps a confident choice and score", () => {
    expect(routeFromDecision({ task: { choice: "write.brand", probabilities: { "write.brand": 0.9 } }, difficulty: { score: 1.8 } })).toMatchObject({
      task: "write.brand",
      difficulty: "hard",
      reason: "classified",
    });
  });

  it("sends low confidence to chat, one step harder", () => {
    expect(routeFromDecision({ task: { choice: "extract", probabilities: { extract: 0.3 } }, difficulty: { score: 0 } })).toMatchObject({
      task: "chat",
      difficulty: "normal",
      reason: "low-confidence",
    });
  });

  it("never routes chat to code-only tasks", () => {
    for (const choice of ["image", "decide", "review", "__proto__", "constructor"]) {
      expect(routeFromDecision({ task: { choice }, difficulty: { score: 1 } }).task).toBe("chat");
    }
  });

  it("treats a missing or non-finite score as normal", () => {
    expect(routeFromDecision({ task: { choice: "chat" } }).difficulty).toBe("normal");
    expect(routeFromDecision({ task: { choice: "chat" }, difficulty: { score: Number.NaN } }).difficulty).toBe("normal");
  });

  it("clamps out-of-range scores", () => {
    expect(routeFromDecision({ task: { choice: "chat" }, difficulty: { score: 9 } }).difficulty).toBe("hard");
    expect(routeFromDecision({ task: { choice: "chat" }, difficulty: { score: -3 } }).difficulty).toBe("easy");
  });
});

describe("classifyChat", () => {
  it("falls back to chat when the classifier throws", async () => {
    const decide = (async () => {
      throw new Error("down");
    }) as unknown as Parameters<typeof classifyChat>[0]["decide"];
    expect(await classifyChat({ table, message: "hi", decide })).toMatchObject({ task: "chat", reason: "classifier-failed" });
  });

  it("sends only the truncated message to the classifier", async () => {
    let seen: unknown;
    const decide = (async (args: { state: unknown }) => {
      seen = args.state;
      return { answers: { task: { choice: "chat" }, difficulty: { score: 1 } } };
    }) as unknown as Parameters<typeof classifyChat>[0]["decide"];
    await classifyChat({ table, message: "x".repeat(10_000), decide });
    expect(seen).toEqual({ message: "x".repeat(4000) });
  });
});

describe("checkRoutingTable", () => {
  const entry = (id: string, type: string, tags: string[], out = "0.000001"): CatalogEntry => ({
    id,
    type,
    tags,
    pricing: { input: "0.000001", output: out },
  });
  const mini: RoutingTable = {
    ...table,
    tasks: {
      ...table.tasks,
      classify: {
        description: "t",
        kind: "language",
        requires: ["structured-output"],
        candidates: ["a/one", "a/two"],
        maxUsdPerMOutput: 1,
      },
    },
  };

  it("flags missing models, wrong kind, missing tags, price over ceiling, single provider", () => {
    const catalog = [entry("a/one", "image", ["structured-output"]), entry("a/two", "language", [], "0.000005")];
    const issues = checkRoutingTable(mini, catalog).filter((i) => i.task === "classify");
    const msgs = issues.map((i) => i.message).join(" | ");
    expect(msgs).toMatch(/is a image model/);
    expect(msgs).toMatch(/missing capability: structured-output/);
    expect(msgs).toMatch(/over the task ceiling/);
    expect(msgs).toMatch(/share one provider/);
    expect(checkRoutingTable(mini, []).some((i) => i.message === "not in the gateway catalog")).toBe(true);
  });

  it("converts per-token prices to per-million", () => {
    expect(perMillion("0.0000025")).toBe(2.5);
    expect(perMillion(undefined)).toBeNull();
    expect(perMillion("n/a")).toBeNull();
  });
});
