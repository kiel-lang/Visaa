# Contributing to VISAAA

Thanks for helping. VISAAA is run by small-business owners who are trusting it with their accounts, so changes are reviewed carefully. This page explains how.

## Branches and pull requests
- Work on a branch, never on `main`. Name it after the change, for example `fix/slack-retry` or `feat/telemetry-page`.
- Open a pull request against `main`. Keep it to one change, and say what it does and how you tested it.
- Every PR needs green CI and an approval from a maintainer before it merges. Nobody pushes to `main` directly.
- Large changes (more than half a day of work, or anything touching change control, auth, approvals, secrets, migrations or telemetry): open an issue or a draft PR with the plan first.

## Tests and checks
Run these before you push; CI runs the same:

```bash
npm ci
npx next build      # also generates the route types tsc needs
npx tsc --noEmit
npx eslint .
npm test
```

- Add or update tests with every behavior change. Bug fixes come with a test that fails without the fix.
- Database tests use a real, throwaway Postgres from local binaries (see `tests/helpers/pg.ts`). Install Postgres or set `VISAAA_PG_BIN` so they run instead of skipping; CI fails if they skip.
- Validate every boundary with zod. Parse, don't cast.
- Every model call goes through the Vercel AI Gateway with a `provider/model` id from `lib/models`. Don't import a provider SDK.
- Migrations are expand-contract only. Never edit a migration that has shipped; add a new one.
- Use made-up names in code, tests and docs (`acme/shop`, `example.com`). Never commit secrets, real customer data or the names of real businesses. CI runs secret scanners and a denylist scan over the whole history.

## The lanes
A deployed VISAAA classifies every pull request into a lane before anything merges (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)):

| Lane | What it covers | Who approves |
|---|---|---|
| Automatic | Owner configuration only, nothing widens | The gatekeeper, with Pause and Restore buttons for the owner |
| Owner | Owner configuration that widens a capability, or a change proposed from untrusted input | The owner, in plain language |
| Developer | Everything else, including **all code** | A repository admin on GitHub |

**Code changes are always the Developer lane.** Code means everything executable: `.ts` and `.tsx` files, tests, migrations, `package.json` and lockfiles, workflows and build config. If your PR touches any of it, it will never be merged automatically and never by an owner tap. Configuration (`agents/*.yaml`, `playbooks/*.md`, `visaaa.*.json`) is data that the code parses; it is never executed.

## Using AI coding agents
Coding agents are welcome. They must follow [AGENTS.md](AGENTS.md). The project's own two-family model review process is described in [docs/models.md](docs/models.md).

## Security issues
Don't file them as issues or PRs. See [SECURITY.md](SECURITY.md).

## License
By contributing, you agree that your contributions are licensed under the MIT License in [LICENSE](LICENSE).
