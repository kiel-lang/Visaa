/**
 * Two-family review of an implementation plan (see docs/models.md).
 *
 *   npm run review:plan -- path/to/plan.md --out reviews/ [--exclude anthropic]
 *
 * Needs AI_GATEWAY_API_KEY (or a Vercel OIDC token) in the environment. The
 * key is read by the AI SDK's gateway provider and never printed.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { generateText } from "ai";
import {
  FAMILY_PREFERENCE,
  buildPlanPrompt,
  excludeFrom,
  hasGatewayCredentials,
  loadRoutingTable,
  parseArgs,
  pickReviewers,
  reviewCandidates,
  runReviews,
} from "./lib";

const root = path.resolve(import.meta.dirname, "..", "..");
const { positional, flags } = parseArgs(process.argv.slice(2));
const [planFile] = positional;
if (!planFile || !flags.out) {
  console.error("usage: npm run review:plan -- <plan.md> --out <dir> [--exclude anthropic]");
  process.exit(2);
}
if (!hasGatewayCredentials(process.env)) {
  console.error("AI_GATEWAY_API_KEY is not set (or VERCEL_OIDC_TOKEN). Nothing was sent.");
  process.exit(2);
}

const models = pickReviewers({
  candidates: reviewCandidates(loadRoutingTable(root)),
  prefer: FAMILY_PREFERENCE.plan,
  exclude: excludeFrom(flags.exclude),
});
const name = path.basename(planFile);
const review = buildPlanPrompt(readFileSync(planFile, "utf8"), name);
const slug = `plan-${name.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9-]+/g, "-").toLowerCase()}`;

console.log(`Reviewing ${name} with ${models.join(" and ")}...`);
const results = await runReviews({
  models,
  review,
  outDir: flags.out,
  slug,
  title: `Plan review: ${name}`,
  generate: async ({ model, instructions, prompt }) => (await generateText({ model, instructions, prompt })).text,
});
for (const r of results) console.log(`${r.ok ? "wrote" : "FAILED"} ${r.file}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
