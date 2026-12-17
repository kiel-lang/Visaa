/**
 * Two-family review of a pull request diff (see docs/models.md).
 *
 *   npm run review:pr -- <number> --out reviews/ [--repo owner/name] [--exclude anthropic]
 *
 * Reads the diff with `gh pr diff`. Needs AI_GATEWAY_API_KEY (or a Vercel OIDC
 * token) in the environment. The key is read by the AI SDK's gateway provider
 * and never printed. Reviews are advisory and are written to files, not posted.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { generateText } from "ai";
import { z } from "zod";
import {
  FAMILY_PREFERENCE,
  buildPrPrompt,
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
const pr = z.coerce.number().int().positive().safeParse(positional[0]);
const repo = z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/).optional().safeParse(flags.repo);
if (!pr.success || !repo.success || !flags.out) {
  console.error("usage: npm run review:pr -- <number> --out <dir> [--repo owner/name] [--exclude anthropic]");
  process.exit(2);
}
if (!hasGatewayCredentials(process.env)) {
  console.error("AI_GATEWAY_API_KEY is not set (or VERCEL_OIDC_TOKEN). Nothing was sent.");
  process.exit(2);
}

const repoArgs = repo.data ? ["--repo", repo.data] : [];
const gh = (args: string[]) => execFileSync("gh", [...args, ...repoArgs], { maxBuffer: 64 * 1024 * 1024 }).toString("utf8");
const diff = gh(["pr", "diff", String(pr.data)]);
const title = z
  .object({ title: z.string() })
  .parse(JSON.parse(gh(["pr", "view", String(pr.data), "--json", "title"]))).title;

const models = pickReviewers({
  candidates: reviewCandidates(loadRoutingTable(root)),
  prefer: FAMILY_PREFERENCE.pr,
  exclude: excludeFrom(flags.exclude),
});

console.log(`Reviewing PR #${pr.data} with ${models.join(" and ")}...`);
const results = await runReviews({
  models,
  review: buildPrPrompt(diff, { number: pr.data, title }),
  outDir: flags.out,
  slug: `pr-${pr.data}`,
  title: `PR #${pr.data} review: ${title}`,
  generate: async ({ model, instructions, prompt }) => (await generateText({ model, instructions, prompt })).text,
});
for (const r of results) console.log(`${r.ok ? "wrote" : "FAILED"} ${r.file}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
