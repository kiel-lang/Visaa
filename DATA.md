# What VISAAA sends, and what it never sends

Telemetry is **off by default**. A VISAAA install sends nothing upstream unless its owner turns it on.

## Turning it on or off
- Setup asks once, in plain words. The setting lives in `visaaa.telemetry.json`. Turning it on, or raising its level, is a configuration change that the owner approves.
- `VISAAA_TELEMETRY=off` or `DO_NOT_TRACK=1` in the environment always turns it off. The environment can never turn it on.
- The console's **See exactly what we send** page shows each payload before and after it is sent. Every payload is also written to the install's own log.

## Levels
| Level | What's included |
|---|---|
| `off` (default) | Nothing. |
| `health` | VISAAA version, enabled packs, `doctor` check results, error *codes* with counts, run counts, change counts by lane, and per task type: model id, calls, failures, tokens, cost, median latency. |
| `routing` | Everything in `health`, plus per task type and model: how many results the owner approved, rejected, edited or retried. This feeds the public model evaluations that decide which model handles each kind of task. |

## Never sent, at any level
Prompts, model outputs, messages, documents, brand book or business facts, customer or store names, email addresses, URLs, IP addresses, account or repository identifiers, and secrets.

This is enforced in code, not only promised: `lib/telemetry/schema.ts` is the complete shape of every payload. Every object is strict and every string must match a narrow pattern, so free text has nowhere to go. A payload that doesn't fit isn't sent. The install id is a random UUID, not derived from any account.

## Sharing an example
The one exception to "no content" is an explicit **Share this example** button on a single item, for bug reports. It shows a redacted preview and sends only what the owner confirms.

## Changes to this policy
Any change to `lib/telemetry/schema.ts` needs a maintainer review and bumps `schemaVersion`. The release notes say what changed.
