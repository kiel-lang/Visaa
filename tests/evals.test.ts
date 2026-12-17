import { readFileSync } from "node:fs";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { routingTable } from "../lib/models";
import { eligibleModels, pickJudges, runEvals } from "../lib/evals/run";
import { aggregate, applyRecommendations, recommend, runChecks } from "../lib/evals/score";
import { FixtureSchema, type RunResult } from "../lib/evals/types";
import { RoutingTableSchema } from "../lib/models/schema";

const fixtures = z.array(FixtureSchema).parse(JSON.parse(readFileSync("evals/fixtures/core.json", "utf8")));

describe("eval fixtures", () => {
  it("parse, have unique ids, and every check-only fixture has checks", () => {
    expect(new Set(fixtures.map((f) => f.id)).size).toBe(fixtures.length);
    for (const f of fixtures) expect(f.checks.length + (f.rubric ? 1 : 0)).toBeGreaterThan(0);
  });
});

describe("checks", () => {
  it("scores each check type", () => {
    expect(runChecks("Refund.", [{ type: "equalsOneOf", values: ["refund"] }]).passed).toBe(1);
    expect(runChecks("one two three", [{ type: "maxWords", n: 2 }]).passed).toBe(0);
    expect(runChecks("```json\n{\"quantity\": 3, \"order_number\": \"A-1\"}\n```", [{ type: "jsonFields", fields: { quantity: 3, order_number: "a-1" } }]).passed).toBe(1);
    expect(runChecks("not json", [{ type: "jsonFields", fields: { a: 1 } }]).passed).toBe(0);
    expect(runChecks("we curated this", [{ type: "excludesAll", values: ["Curated"] }]).passed).toBe(0);
  });
});

describe("judges", () => {
  it("never let a family judge itself, and use two different families", () => {
    const j = pickJudges("anthropic/x", ["anthropic/j", "openai/a", "openai/b", "google/c"]);
    expect(j).toEqual(["openai/a", "google/c"]);
  });
});

const mock = (text: string, out = 10) =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: out, text: out, reasoning: 0 } },
      warnings: [],
    }),
  });

describe("runEvals", () => {
  const catalog = [
    { id: "a/good", type: "language", tags: ["tool-use"], pricing: { input: "0.000001", output: "0.000002" } },
    { id: "b/bad", type: "language", tags: [], pricing: { input: "0.000001", output: "0.000002" } },
    { id: "c/judge", type: "language", tags: [], pricing: { input: "0", output: "0" } },
    { id: "d/judge", type: "language", tags: [], pricing: { input: "0", output: "0" } },
  ] as never;
  const fx = fixtures.filter((f) => f.id === "classify-refund-request" || f.id === "short-subject-line");

  it("runs checks, cross-family judges, and accounts cost", async () => {
    const models: Record<string, MockLanguageModelV4> = {
      "a/good": mock("refund"),
      "b/bad": mock("shipping"),
      "c/judge": mock("5"),
      "d/judge": mock("4"),
    };
    const r = await runEvals(fx, { classify: ["a/good", "b/bad"], "write.short": ["a/good"] }, {
      model: (id) => models[id],
      catalog,
      judges: ["c/judge", "d/judge"],
      budgetUsd: 1,
    });
    const good = r.find((x) => x.model === "a/good" && x.task === "classify")!;
    const bad = r.find((x) => x.model === "b/bad")!;
    expect(good.checksPassed).toBe(1);
    expect(bad.checksPassed).toBe(0);
    expect(good.usd).toBeCloseTo((100 * 1 + 10 * 2) / 1e6);
    const subject = r.find((x) => x.task === "write.short")!;
    expect(subject.judgeScores.map((j) => j.score)).toEqual([5, 4]);
  });

  it("stops before exceeding the budget", async () => {
    await expect(
      runEvals(fx, { classify: ["a/good"] }, { model: () => mock("refund"), catalog, judges: [], budgetUsd: 0 }),
    ).rejects.toThrow(/budget/);
  });

  it("records a failing model as an error, not a crash", async () => {
    const boom = new MockLanguageModelV4({ doGenerate: async () => { throw new Error("provider down"); } });
    const r = await runEvals(fx.slice(0, 1), { classify: ["a/good"] }, { model: () => boom, catalog, judges: [], budgetUsd: 1 });
    expect(r[0]).toMatchObject({ ok: false, error: expect.stringMatching(/provider down/) });
  });

  it("filters eligible models by kind, tags and price", () => {
    expect(eligibleModels(catalog, { kind: "language", requires: ["tool-use"] })).toEqual(["a/good"]);
  });
});

describe("recommendations", () => {
  const table = RoutingTableSchema.parse(JSON.parse(readFileSync("config/models.routing.json", "utf8")));
  const res = (model: string, checks: number, usd: number, ok = true): RunResult => ({
    fixture: "f", task: "classify", model, ok, output: "", checksPassed: checks, checksTotal: 1, judgeScores: [], usd, ms: 10,
  });
  const current = table.tasks.classify.candidates[0];

  it("switches only on clear evidence, and keeps the old primary as a fallback", () => {
    const scores = aggregate([
      ...[1, 1, 0].map((c) => res(current, c, 0.001)),
      ...[1, 1, 1].map((c) => res("x/better", c, 0.001)),
    ]);
    const recs = recommend(table, scores);
    const r = recs.find((x) => x.task === "classify")!;
    expect(r.proposed).toBe("x/better");
    const next = applyRecommendations(table, recs, { evaluatedAt: "2026-12-12", scorecard: "https://example.com/s" });
    expect(next.tasks.classify.candidates.slice(0, 2)).toEqual(["x/better", current]);
    expect(next.source).toBe("eval");
    expect(RoutingTableSchema.safeParse(next).success).toBe(true);
  });

  it("prefers a much cheaper model of equal quality, but not one with errors or too few runs", () => {
    const base = [1, 1, 1].map((c) => res(current, c, 0.01));
    expect(recommend(table, aggregate([...base, ...[1, 1, 1].map((c) => res("x/cheap", c, 0.001))])).find((x) => x.task === "classify")!.proposed).toBe("x/cheap");
    expect(recommend(table, aggregate([...base, res("x/few", 1, 0.001)])).find((x) => x.task === "classify")!.proposed).toBeNull();
    expect(recommend(table, aggregate([...base, res("x/err", 1, 0.001), res("x/err", 1, 0.001), res("x/err", 0, 0, false)])).find((x) => x.task === "classify")!.proposed).toBeNull();
  });

  it("does not move tasks whose primary wasn't evaluated", () => {
    expect(recommend(table, []).every((r) => r.proposed === null)).toBe(true);
    expect(routingTable()).toBeDefined();
  });
});
