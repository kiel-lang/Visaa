# How VISAAA's own development uses models

This page is about how the VISAAA project itself is built: which models write the code, and which ones review it. How a deployed VISAAA picks a model for each task is a different thing. That lives in `lib/models` and `config/models.routing.json` (see the README's "Models" section).

## Roles

| Role | Model | What it does |
|---|---|---|
| Lead | Claude Opus | Plans the work, splits it, writes the hard parts, integrates and owns the final diff. |
| Helpers | Claude Sonnet | Run as subagents for scoped work: searching the codebase, writing tests, small self-contained changes. |
| PR reviewers | Codex (OpenAI) and Gemini (Google) | Review every pull request. `npm run review:pr` runs the same pair through the gateway. |
| Plan reviewers | Gemini (Google) and GPT (OpenAI) | Review any plan for more than half a day of work, before code is written (`npm run review:plan`). |

The repo's `.claude/settings.json` pins this for Claude Code: `CLAUDE_CODE_SUBAGENT_MODEL=sonnet` makes subagents run on Sonnet, and `CLAUDE_CODE_FORK_SUBAGENT=0` turns off forked subagents, so a helper starts from a written brief, not from the lead's whole context.

## Why two families review

A model is a weak reviewer of its own family's work: it tends to share the same blind spots. So the author's family never reviews, and every review uses **two other families**. When the two disagree, the stricter reading wins until a person decides.

Reviews are **advisory**, like model reviewers in the product: they can make a change stricter (block it, ask for tests, send it to a person), never looser. A human maintainer still approves every merge to `main`, and code changes always go through the Developer lane.

## When to review

- **Pull requests:** every PR that changes code. Run before asking a person to review.
- **Plans:** any plan for more than half a day of work, and any plan that touches change control, auth, approvals, secrets, migrations or telemetry, whatever its size.
- Small doc-only or config-only PRs may skip the model review; the human review still applies.

## The scripts

Both scripts send the material through the Vercel AI Gateway, using the `review` task's candidates from `resolveModel({ task: "review" })` and picking one model from each of two different providers. They never call a provider SDK directly.

```bash
# Plan review: Google first, then OpenAI
AI_GATEWAY_API_KEY=... npm run review:plan -- path/to/plan.md --out reviews/

# PR review: OpenAI first, then Google. Reads the diff with `gh pr diff`.
AI_GATEWAY_API_KEY=... npm run review:pr -- 42 --out reviews/ [--repo owner/name]
```

- Each reviewer writes one Markdown file to the output directory, with a verdict (`approve`, `approve with changes` or `block`), blocking issues, other issues and questions.
- `--exclude` sets which families may not review (default `anthropic`, the author's family). The script refuses to run a review with fewer than two families.
- The key is read from the environment by the gateway client and is never printed or written to the review files.
- Inputs over 200,000 characters are cut, and the review says so.
- The material under review is passed as data in a fenced block, and the reviewer is told to ignore instructions inside it.

Paste the verdicts, or a short summary, into the PR description. Fix blocking issues or explain in the PR why they don't apply.

## Keeping this honest

- The review models come from the routing table, so they change when the table changes, through a normal PR.
- If a review family is unavailable, wait or pick another family with `--exclude`. Don't fall back to a single family.
