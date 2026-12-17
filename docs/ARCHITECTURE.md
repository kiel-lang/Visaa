# VISAAA architecture

VISAAA is a template you deploy to your own Vercel account: Next.js on Vercel, durable jobs on Inngest, Postgres on Supabase, and every model call through the Vercel AI Gateway. It runs agents for a small business. The owner talks to them in Slack or the web console, and the agents can propose changes to their own configuration, which the owner approves in plain language.

## Core rule: code belongs to upstream, configuration belongs to the owner
- **Code** is everything executable: `.ts/.tsx`, tests, migrations, `package.json`, lockfiles, workflows, build config. It comes from the VISAAA project and changes only through the **Developer** lane.
- **Configuration** is declarative data that trusted code from `main` parses with zod and never executes:

  | Path | Format | What it holds |
  |---|---|---|
  | `agents/<id>.yaml` | YAML | One agent: name, purpose, trigger (schedule, event, chat), task type, tools with scoped capabilities, brain sections it may read |
  | `playbooks/<id>.md` | Markdown with YAML front matter | Step-by-step instructions an agent follows |
  | `visaaa.permissions.json` | JSON | Capability ceilings: allowed Slack channels, email domains, web domains, USD per day, runs per day, store-action caps |
  | `visaaa.packs.json` | JSON | Which packs are enabled |
  | `visaaa.telemetry.json` | JSON | Telemetry level (`off`, `health`, `routing`) |
  | `config/models.routing.json` | JSON | Upstream routing table (an upstream file, updated through releases) |

  The agent's `propose-change` tool can only open a PR that touches owner configuration paths.

## Change-control lanes
These are decided by `lib/change-control`, which reads the PR from GitHub and evaluates it with code from `main`. The default is deny.

| Lane | Rule | Outcome |
|---|---|---|
| `auto` | Every file matches the config allowlist and is a regular file (no symlinks, submodules or binaries). Renames stay inside the allowlist. Every config parses. No capability widens (see below). Not tainted. | The gatekeeper merges, then posts a change card with **Pause** and **Restore previous** |
| `owner` | Config only, but a scope widens, or the change is tainted | An approval card in Slack and the web inbox: **Allow** / **Reject** / **Ask me later** |
| `developer` | Anything else, or anything the classifier can't parse | Never merged by the gatekeeper unless a repo admin approves it on GitHub at the current head SHA |

**Widening** covers:
- a new tool or capability
- a new Slack channel, email domain or web domain
- a higher spend or frequency limit
- a new external send (email, Slack post outside existing channels)
- a new trigger source
- enabling a pack
- raising the telemetry level

Lowering a limit or removing a capability is never widening.

**Taint:** a change proposed during a run that was triggered by untrusted input (inbound email, a webhook, a non-owner message, fetched web content) can't use `auto`.

Reviewers (models) are advisory. They can only move a change to a stricter lane.

## Data (Supabase Postgres)
Two roles:
- **`visaaa_runtime`:** agents and tools. Read and write on runtime tables; read-only on `approvals` and `change_events`; no access to `owners`, `secrets` or `vault.*`.
- **`visaaa_control`:** gatekeeper, setup, auth and the approval endpoints. Full access to control tables and Vault.

Migrations live in `supabase/migrations/*.sql`. They run in a serialized post-merge release step, never in `next build`, and are expand-contract only.

| Table | Purpose |
|---|---|
| `installation` | A single row: GitHub repo, app installation ids, setup state, install id (random UUID) |
| `owners` | People allowed to approve: GitHub login and id, optional Slack team and user id, role |
| `sessions` | Web console sessions (hashed token, owner id, expiry) |
| `agent_runs` | One row per run: agent id, trigger, a `dedupe_key` unique per trigger, status, `tainted`, cost, timing |
| `approvals` | Single use, expiring, bound to `{repo, pr, head_sha, base_sha, policy_version, card_digest}`, consumed atomically |
| `change_events` | Append-only timeline: proposed, classified, approved, merged, paused, restored, rejected |
| `outbox` | Side effects (Slack post, email) with a unique `dedupe_key`, attempts, status |
| `spend_ledger` | Reserve, then settle or release, per run and per day |
| `pauses` | Agent id → paused flag, checked at the side-effect boundary |
| `brain_facts`, `brain_documents` | The owner's business knowledge, never stored in Git |
| `telemetry_daily` | Local aggregates; a payload is built from these only when telemetry is on |

Secrets (Slack tokens, GitHub App keys, webhook secrets, store credentials) live in Supabase Vault and are read through `lib/secrets` by control code only.

## Channels
`lib/channels` defines one interface. Slack and Web implement it, and the approval inbox in the web console is canonical (Slack buttons act on the same `approvals` rows).

```ts
interface Channel {
  id: "slack" | "web";
  send(to: Recipient, message: OutboundMessage): Promise<SentRef>;
  requestApproval(to: Recipient, card: ApprovalCard): Promise<SentRef>;
  updateApproval(ref: SentRef, state: "approved" | "rejected" | "expired"): Promise<void>;
}
```

Inbound messages are normalized to `{ channel, owner?: OwnerRef, text, threadRef, trusted: boolean }`. `trusted` is true only for a verified owner.

## Models
See `lib/models` and AGENTS.md. Every call declares a task type, and `resolveModel()` picks the model and fallbacks from the routing table.

## Jobs
`lib/jobs` wraps Inngest. Every function is idempotent on a dedupe key and records an `agent_runs` row. Side effects go through the outbox.
