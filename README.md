# VISAAA

**Vercel · Inngest · Supabase · Agnostic · Agentic · Architecture**

VISAAA is an open-source AI assistant for a small business that you run in your own accounts. You deploy it with one click, talk to it in Slack or in your browser, and it learns how your business works. It runs small agents for you, such as drafting product copy, sorting email or posting a daily summary, and it can suggest changes to its own setup. Nothing that widens what it is allowed to do happens until you say yes in plain language, and every change is saved in your own GitHub repository, so you can see it and undo it.

> **Status: early development.** The pieces are being built and tested. It is not ready to run a real business yet.

<!-- Screenshots and a short video are coming. -->

## Deploy

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FKelsonLLC%2Fvisaaa&project-name=visaaa&repository-name=visaaa&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22supabase%22%2C%22productSlug%22%3A%22supabase%22%7D%2C%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22inngest%22%2C%22productSlug%22%3A%22account%22%7D%5D)

You need free or paid accounts with Vercel and GitHub. The button sets up the rest.

## What happens after you click

1. **Vercel copies VISAAA into a new GitHub repository that you own** and creates a project for it.
2. **It adds a database (Supabase) and a job runner (Inngest)** to your Vercel account. Both start on their free plans.
3. **Vercel builds and publishes your copy.** This takes a few minutes.
4. **Open your new site and go to `/setup`.** Setup connects GitHub, then optionally Slack, and asks whether you want to share anonymous usage numbers (the default is no).
5. **The assistant interviews you about your business** and proposes its first agent as a change you can read and approve.

Everything runs in your accounts. You pay the providers directly for what you use, and model costs go through your own Vercel AI Gateway with spending limits you set.

## How changes are kept safe

Every change to how VISAAA behaves is a pull request in your repository. Before anything is merged, a checker decides which of three lanes it belongs in:

- **Automatic:** small changes to settings that don't give the assistant any new power, for example rewording an agent's instructions or lowering a spending limit. These go live on their own, and you get a note with **Pause** and **Restore previous** buttons.
- **Ask the owner:** anything that gives the assistant more reach, such as a new tool, a new Slack channel or email domain, a higher spending limit, or a new way to start a job. Changes suggested while the assistant was reading outside content (an incoming email, a web page) also land here. You get a card with **Allow**, **Reject** and **Ask me later**.
- **Developer:** any change to the program itself, or anything the checker can't understand. VISAAA never merges these by itself. A person with admin rights on the repository has to approve them on GitHub.

When in doubt, the checker picks the stricter lane. AI reviewers can only make a lane stricter, never looser.

## Slack or browser

You can use either one, or both.

- **Slack:** the assistant posts in the channels you allow, and approval cards come with buttons.
- **Browser:** your site has a private console with a chat and an inbox of things waiting for you. The inbox is the main record: a Slack button and the console act on the same approval, and each approval can be used only once.

## Models

Every model call goes through the Vercel AI Gateway, so VISAAA isn't tied to one AI company. Each job declares what kind of task it is (chat, short copy, long on-brand copy, data extraction and so on), and a routing table picks a model for it, with fallbacks if one provider is down. You can pin a specific model for any task.

The aim is for the routing table to come from public evaluations of which model does each kind of task best for the price. **That hasn't happened yet: today's routing defaults are hand-picked and not yet evaluated.** The table says so itself (`"source": "initial-defaults"`), and it will say when that changes.

## Telemetry

Off by default. If you turn it on, VISAAA sends a once-a-day report of counts and costs, never your prompts, messages, documents, customer or business names, emails, web addresses or secrets. The console's **See exactly what we send** page (`/console/telemetry`) shows the report before it is sent, and every report is also written to your own logs. Read [DATA.md](DATA.md) for the full list.

## For developers

**Stack:** Next.js 16 on Vercel, Inngest for durable jobs, Supabase Postgres (two database roles: `visaaa_runtime` for agents, `visaaa_control` for the gatekeeper and auth), the Vercel AI SDK through the AI Gateway, zod at every boundary. Node 24.

```bash
npm ci
npm run dev            # local dev server
npm run build          # production build (also generates route types)
npm run typecheck      # tsc --noEmit, after a build
npm run lint           # eslint
npm test               # vitest
npm run db:migrate     # apply supabase/migrations (release step, never during build)
npm run check:routing  # check the routing table against the live gateway catalog
npm run scrub          # denylist scan of tracked files and commit messages
```

**Tests:** `npm test` runs everything. Database tests start a throwaway Postgres from local binaries (`initdb` and `pg_ctl` on your PATH, in a common install location, or in `VISAAA_PG_BIN`) and are skipped when none are found. CI sets `VISAAA_REQUIRE_PG=1`, which turns that skip into a failure.

**Read next:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design, [AGENTS.md](AGENTS.md) for the rules coding agents follow here, and [docs/models.md](docs/models.md) for how the project's own development uses models.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: work on a branch, open a pull request, keep tests green. Changes to code always go through the Developer lane and need a maintainer's approval.

## Security

Please don't open a public issue for a vulnerability. Report it privately through GitHub's **Report a vulnerability** button on this repository. See [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).

Built by Kelson (https://kelson.agency). Want it set up for you? Get in touch.
