/**
 * Evaluate routing-table candidates (and, optionally, new catalog models) on
 * the fixture suite, write a scorecard, and propose an updated routing table.
 *
 *   AI_GATEWAY_API_KEY=... npm run evals -- --budget 5 [--tasks classify,extract] [--new] [--out evals/results]
 *
 * Spends real money (bounded by --budget). Never prints the API key.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { fetchCatalog } from "../lib/models/catalog";
import { RoutingTableSchema, type Task } from "../lib/models/schema";
import { eligibleModels, runEvals } from "../lib/evals/run";
import { aggregate, applyRecommendations, recommend } from "../lib/evals/score";
import { FixtureSchema } from "../lib/evals/types";

const { values } = parseArgs({
  options: {
    budget: { type: "string", default: "5" },
    tasks: { type: "string" },
    new: { type: "boolean", default: false },
    max: { type: "string", default: "4" },
    out: { type: "string", default: "evals/results" },
  },
});
if (!process.env.AI_GATEWAY_API_KEY && !process.env.VERCEL_OIDC_TOKEN) {
  console.error("Set AI_GATEWAY_API_KEY (or run under Vercel OIDC).");
  process.exit(2);
}
const budgetUsd = Number(values.budget);
if (!(budgetUsd > 0)) throw new Error("--budget must be a positive number of USD");

const table = RoutingTableSchema.parse(JSON.parse(readFileSync("config/models.routing.json", "utf8")));
const fixtures = z.array(FixtureSchema).parse(JSON.parse(readFileSync("evals/fixtures/core.json", "utf8")));
const only = values.tasks ? new Set(values.tasks.split(",")) : null;
const catalog = await fetchCatalog();

const candidates: Record<string, string[]> = {};
for (const task of new Set(fixtures.map((f) => f.task))) {
  if (only && !only.has(task)) continue;
  const route = table.tasks[task as Task];
  const list = [...route.candidates];
  if (values.new) {
    const extra = eligibleModels(catalog, route).filter((id) => !list.includes(id));
    list.push(...extra.slice(0, Number(values.max)));
  }
  candidates[task] = list;
}

const judges = table.tasks.review.candidates;
const started = new Date();
const results = await runEvals(
  fixtures.filter((f) => candidates[f.task]),
  candidates,
  { catalog, judges, budgetUsd, log: (l) => console.log(l) },
);
const scores = aggregate(results);
const recs = recommend(table, scores).filter((r) => candidates[r.task]);

const stamp = started.toISOString().slice(0, 10);
const dir = join(values.out ?? "evals/results", stamp);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "results.json"), JSON.stringify(results, null, 2));
writeFileSync(join(dir, "scores.json"), JSON.stringify(scores, null, 2));

const md = [
  `# VISAAA model scorecard, ${stamp}`,
  "",
  `${fixtures.length} fixtures, judges: ${judges.join(", ")}. Spend: $${results.reduce((a, r) => a + r.usd, 0).toFixed(4)} (candidates only).`,
  "",
  "| Task | Model | Quality | Checks | Judges | $/run | p50 ms | Errors |",
  "|---|---|---|---|---|---|---|---|",
  ...scores
    .sort((a, b) => a.task.localeCompare(b.task) || b.quality - a.quality)
    .map((s) => `| ${s.task} | ${s.model} | ${s.quality} | ${s.checkRate ?? "–"} | ${s.judgeMean ?? "–"} | ${s.usdPerRun} | ${s.p50Ms} | ${s.errors} |`),
  "",
  "## Recommendations",
  "",
  ...recs.map((r) => `- **${r.task}**: ${r.proposed ? `switch ${r.current} → ${r.proposed} (${r.reason})` : r.reason}`),
  "",
].join("\n");
writeFileSync(join(dir, "SCORECARD.md"), md);

if (recs.some((r) => r.proposed)) {
  const next = applyRecommendations(table, recs, { evaluatedAt: stamp, scorecard: `evals/results/${stamp}/SCORECARD.md` });
  writeFileSync(join(dir, "models.routing.proposed.json"), JSON.stringify(RoutingTableSchema.parse(next), null, 2) + "\n");
}
console.log(`\nWrote ${dir}/SCORECARD.md`);
