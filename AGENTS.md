# AGENTS.md

Instructions for any coding agent (Claude Code, Codex, Cursor, ...) working on this repo.

> Work in progress. Architecture, conventions, review and merge rules land here in milestone M1.

## Ground rules
- Every model call goes through the Vercel AI Gateway. Declare a task type and get the model from `resolveModel()` in `lib/models` (ids live in `config/models.routing.json`, checked against the live catalog by `npm run check:routing`). Spread its `providerOptions` so gateway fallbacks apply. Never hardcode a model id and never import a provider SDK (ESLint enforces this).
- Telemetry is opt-in and content-free. Anything sent upstream must fit `lib/telemetry/schema.ts`; changing that schema needs a maintainer review and a `schemaVersion` bump (see DATA.md).
- Work on a branch and open a pull request. Never push to `main`.
- Validate every boundary with zod. Parse, don't cast.
- Never commit secrets, real customer data, or names of real businesses.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
