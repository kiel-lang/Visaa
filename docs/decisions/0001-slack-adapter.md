# 0001: Slack adapter, Vercel Chat SDK or a thin Web API client

Status: accepted. Date: 2026-12-12.

## Decision
Write a thin Slack adapter on Slack's Web API using `fetch`. Do not adopt the Vercel Chat SDK (`chat` + `@chat-adapter/slack`, both 4.48.0 at evaluation time).

## What was evaluated
The published packages and their bundled docs (`npm pack`, read offline; nothing was installed in the app and no Slack calls were made).

| Criterion | Chat SDK | Verdict |
|---|---|---|
| Signature verification | Built into the Slack adapter (HMAC, `timingSafeEqual`). | Fits, but it is about 40 lines for us to own and test, with the 5 minute window under our control. |
| Block Kit approval buttons | Cards are JSX components that compile to Block Kit; actions are routed to `onAction` handlers. | Works, but through its card abstraction. |
| Full control over deterministic card rendering | Rendering is done by the SDK's card-to-Block-Kit converter. We would need to guarantee byte-stable output, mrkdwn escaping of model text and a labeled "unverified" section across SDK upgrades. | Weak. Our approval card is a security surface; the renderer must be a pure function we snapshot-test and own. |
| No hidden persistence that bypasses our DB | `Chat` requires a `state` adapter (memory, Redis, ioredis or Postgres). The Slack adapter stores event dedupe (`slack:event-delivered:*`), thread subscriptions, locks, user and channel caches, participants and workspace installations in it. | Fails. It would add a second store next to Supabase (or a second Postgres schema) holding dedupe and install state, outside `visaaa_runtime` / `visaaa_control` role separation and outside the `outbox` and `approvals` model. |

Other factors:
- The `Chat` class owns the webhook-to-handler pipeline (mentions, subscriptions, locking). We need the opposite: verify, dedupe through our own store, ack in under 3 seconds and hand off to Inngest, where the run row and `dedupe_key` live.
- Size and churn: about 1.2 MB for `chat` alone, plus `@slack/web-api` and `@slack/socket-mode`, for the two Slack methods we call (`chat.postMessage` and `chat.update`). The surface is moving quickly (a 4.x line already).
- Multi-platform reach (Teams, Discord) is not a goal for the owner-approval use case. Web and Slack are the only channels.

## Consequences
- `lib/channels/slack` contains: signature verification, the card renderer, mrkdwn escaping, a small typed `slackApi()` over `fetch`, and the `SlackChannel` class implementing `Channel`.
- The bot token and signing secret are read through an injected `getSecret()`, never from the environment inside the adapter.
- Event dedupe uses an injected `EventDedupeStore` backed by our database, and approval actions go to an injected `onApprovalAction` handler.
- If we later want another platform, we add another `Channel` implementation; revisit this decision only if that need appears.
