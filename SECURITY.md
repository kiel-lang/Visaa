# Security policy

## Reporting a vulnerability

Please report vulnerabilities **privately** through GitHub Security Advisories: open this repository's **Security** tab and choose **Report a vulnerability**. Don't open a public issue, pull request or discussion for a security problem.

Include what you can: the affected file or route, the steps to reproduce, the impact you expect, and the commit you tested. We aim to acknowledge a report within 3 business days and to agree on a fix and disclosure timeline with you. We credit reporters in the advisory unless you ask us not to.

## Scope

In scope: the code in this repository and a default deployment of it, in particular:
- change control: the lane classifier, the gatekeeper, and anything that lets a change merge in a less strict lane than it should
- approvals: binding, expiry, single use, and the Slack and web approval endpoints
- authentication and owner checks for the console and API routes
- capability enforcement for agents and tools, spending limits, and pauses
- database role separation (`visaaa_runtime` and `visaaa_control`) and secret handling
- prompt injection that leads to an action the owner did not approve
- telemetry sending anything outside the schema in `lib/telemetry/schema.ts`

Out of scope:
- vulnerabilities in Vercel, Supabase, Inngest, Slack, GitHub or a model provider themselves (report those to the vendor)
- a deployment whose owner changed the code or weakened its configuration
- anything that needs the database connection string, a Vercel or GitHub admin account, or other credentials the owner already holds
- denial of service by volume, social engineering, and physical attacks
- missing hardening headers or best practices without a demonstrated impact

Only test against deployments you own. Never access, change or keep data that isn't yours.

## Safe harbor

We consider security research carried out in good faith under this policy to be authorized. We won't pursue or support legal action against you for it, including under anti-hacking or anti-circumvention laws, as long as you:
- stay within the scope above and test only your own deployments
- avoid privacy violations, data destruction and service disruption
- stop and report as soon as you find a vulnerability, and share details only with us until a fix is released or we agree on a disclosure date

If a third party brings legal action against you for activity that followed this policy, we will make it known that your actions were authorized by us.

## Supported versions

VISAAA is in early development. Only the latest commit on `main` gets security fixes.
