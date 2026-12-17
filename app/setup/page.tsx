import { Suspense } from "react";
import Link from "next/link";
import { z } from "zod";
import { runChecks } from "@/lib/checks";
import { getInstallation } from "@/lib/db/owners";
import { getSql } from "@/lib/db";
import { runDoctor, type DoctorCheck } from "@/lib/doctor";
import { pendingMigrations } from "@/lib/release/migrations";
import { getSecret } from "@/lib/secrets";
import { deployedRepo } from "@/lib/setup/env";
import { setupAccess } from "@/lib/setup/gate";
import { installUrl } from "@/lib/setup/github-flow";
import { nextStep, PRE_CLAIM_STEPS, STEPS, stepIndex, type WizardFacts } from "@/lib/setup/wizard";
import { applyUpdates, chooseBrowser, protectMain } from "./actions";

type Search = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const NOTICES: Record<string, string> = {
  claimed: "You're now the owner of this VISAAA, and your main branch is protected.",
  "claimed-unprotected": "You're now the owner of this VISAAA. Protecting the main branch didn't work yet; try again below.",
  agent: "The agent app is installed.",
  protected: "Your main branch is protected.",
  "protect-failed": "GitHub didn't accept the protection rules. Check that the gatekeeper app is installed, then try again.",
  "updates-started": "Database updates have started. This usually takes under a minute. Refresh this page to continue.",
  "updates-local": "On a local copy, apply database updates with: npm run db:migrate",
  slack: "Slack is connected, and your Slack account is linked to you as the owner.",
};

const PLATFORM = ["env", "database", "vault", "inngest-reachable", "gateway"] as const;

async function ownerType(owner: string): Promise<"User" | "Organization" | null> {
  try {
    const res = await fetch(`https://api.github.com/users/${encodeURIComponent(owner)}`, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const t = z.object({ type: z.string() }).safeParse(await res.json());
    return t.success && (t.data.type === "Organization" || t.data.type === "User") ? t.data.type : null;
  } catch {
    return null;
  }
}

async function Wizard({ searchParams }: { searchParams: Search }) {
  const sp = await searchParams;
  const notice = NOTICES[one(sp.notice) ?? one(sp.done) ?? ""];

  let access: Awaited<ReturnType<typeof setupAccess>>;
  try {
    access = await setupAccess();
  } catch {
    access = { claimed: false, owner: null };
  }
  if (access.claimed && !access.owner) {
    return (
      <section aria-labelledby="signin" className="mt-6 rounded border p-6">
        <h2 id="signin" className="text-xl font-semibold">
          Sign in to continue
        </h2>
        <p className="mt-2">This VISAAA already has an owner. If that&apos;s you, sign in with GitHub to continue setup.</p>
        <p className="mt-4">
          <a className="inline-block rounded bg-black px-4 py-2 text-white" href="/login">
            Sign in with GitHub
          </a>
        </p>
      </section>
    );
  }

  const platform = await runDoctor({ only: PLATFORM });
  const pending = await pendingMigrations(getSql()).catch(() => null);
  const dbReady = pending !== null && pending.length === 0;
  const [gkSlug, agentSlug, agentInst, inst] = dbReady
    ? await Promise.all([
        getSecret("github.gatekeeper.slug").catch(() => null),
        getSecret("github.agent.slug").catch(() => null),
        getSecret("github.agent.installation_id").catch(() => null),
        getInstallation().catch(() => null),
      ])
    : [null, null, null, null];

  const facts: WizardFacts = {
    platformOk: platform.ok,
    pendingMigrations: pending,
    gatekeeperCreated: gkSlug !== null,
    claimed: access.claimed,
    agentInstalled: agentInst !== null,
    rulesetOk: false,
    setupComplete: inst?.setupState === "complete",
  };
  let rulesetDetail = "";
  if (facts.claimed && facts.agentInstalled) {
    const r = await runDoctor({ only: ["ruleset-matches"] });
    facts.rulesetOk = r.ok;
    rulesetDetail = r.checks[0]?.detail ?? "";
  }

  let current = nextStep(facts);
  // Belt and braces: before the claim, nothing past step 4 is reachable.
  if (!access.owner && !PRE_CLAIM_STEPS.includes(current)) current = "gatekeeper-install";
  const at = stepIndex(current);
  const repo = deployedRepo();

  return (
    <>
      {notice && (
        <p role="status" className="mt-6 rounded border border-green-700 bg-green-50 p-4">
          {notice}
        </p>
      )}
      <ol className="mt-6 space-y-1" aria-label="Setup steps">
        {STEPS.map((s, i) => (
          <li key={s.id} aria-current={s.id === current ? "step" : undefined} className={s.id === current ? "font-semibold" : "text-zinc-600"}>
            {i < at ? "✓ " : `${i + 1}. `}
            {s.title}
            {i < at && <span className="sr-only"> (done)</span>}
          </li>
        ))}
      </ol>

      <section aria-labelledby="next" className="mt-6 rounded border p-6">
        {current === "checks" && (
          <>
            <h2 id="next" className="text-xl font-semibold">
              Step 1: Check the platform
            </h2>
            <p className="mt-2">VISAAA needs a database, secret storage, background jobs and AI models. Something below isn&apos;t ready yet. Fix it in your Vercel project settings, then check again.</p>
            <CheckList checks={platform.checks} />
            <p className="mt-4">
              <Link className="underline" href="/setup">
                Check again
              </Link>
            </p>
          </>
        )}

        {current === "database" && (
          <>
            <h2 id="next" className="text-xl font-semibold">
              Step 2: Update the database
            </h2>
            {pending === null ? (
              <p className="mt-2">VISAAA can&apos;t read the database yet. Wait a minute and refresh. If it keeps happening, check the database connection in your Vercel project.</p>
            ) : (
              <>
                <p className="mt-2">Your database needs {pending.length === 1 ? "one update" : `${pending.length} updates`} before VISAAA can use it. Updates only add things; nothing is deleted.</p>
                <ul className="mt-2 list-disc pl-6 text-sm text-zinc-600">
                  {pending.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </>
            )}
            <form action={applyUpdates} className="mt-4">
              <button type="submit" className="rounded bg-black px-4 py-2 text-white">
                Apply updates
              </button>
            </form>
          </>
        )}

        {current === "gatekeeper-create" && repo && <CreateGatekeeper owner={repo.owner} repoName={repo.name} />}
        {current === "gatekeeper-create" && !repo && <NoRepo />}

        {current === "gatekeeper-install" && (
          <>
            <h2 id="next" className="text-xl font-semibold">
              Step 4: Install the gatekeeper and become the owner
            </h2>
            <p className="mt-2">
              On GitHub, choose <b>Only select repositories</b>, pick {repo ? <b>{`${repo.owner}/${repo.name}`}</b> : "your repository"}, and press Install. GitHub then asks you to authorize the app: that confirms you are an admin of the repository, and makes you the owner of this VISAAA.
            </p>
            {gkSlug ? (
              <p className="mt-4">
                <a className="inline-block rounded bg-black px-4 py-2 text-white" href={installUrl(gkSlug)}>
                  Install the gatekeeper app
                </a>
              </p>
            ) : (
              <p className="mt-4">Create the gatekeeper app first.</p>
            )}
          </>
        )}

        {current === "agent" && (
          <>
            <h2 id="next" className="text-xl font-semibold">
              Step 5: Create and install the agent app
            </h2>
            <p className="mt-2">The agent app lets your assistants suggest changes to their own settings. It can only suggest: the gatekeeper decides what goes in.</p>
            {agentSlug ? (
              <>
                <p className="mt-2">The app exists. Install it on {repo ? <b>{`${repo.owner}/${repo.name}`}</b> : "your repository"} only.</p>
                <p className="mt-4">
                  <a className="inline-block rounded bg-black px-4 py-2 text-white" href={installUrl(agentSlug)}>
                    Install the agent app
                  </a>
                </p>
              </>
            ) : repo ? (
              <OwnerTypeLinks owner={repo.owner} kind="agent" label="Create the agent app" />
            ) : (
              <NoRepo />
            )}
          </>
        )}

        {current === "protect" && (
          <>
            <h2 id="next" className="text-xl font-semibold">
              Step 6: Protect your main branch
            </h2>
            <p className="mt-2">VISAAA adds a rule on GitHub so that nothing reaches your main branch unless the gatekeeper has checked it.</p>
            {rulesetDetail && <p className="mt-2 text-sm text-zinc-600">Status: {rulesetDetail}</p>}
            <form action={protectMain} className="mt-4">
              <button type="submit" className="rounded bg-black px-4 py-2 text-white">
                Protect main
              </button>
            </form>
          </>
        )}

        {current === "channel" && (
          <>
            <h2 id="next" className="text-xl font-semibold">
              Step 7: Choose where to talk to VISAAA
            </h2>
            <p className="mt-2">You can always use the browser. Slack is optional: it lets you chat and approve changes from Slack too.</p>
            <div className="mt-4 flex flex-wrap gap-4">
              <form action={chooseBrowser}>
                <button type="submit" className="rounded bg-black px-4 py-2 text-white">
                  Continue in the browser
                </button>
              </form>
              <Link className="rounded border px-4 py-2" href="/setup/slack">
                Add Slack
              </Link>
            </div>
          </>
        )}

        {current === "done" && (
          <>
            <h2 id="next" className="text-xl font-semibold">
              You&apos;re all set
            </h2>
            <p className="mt-2">VISAAA is ready. Open the console to talk to your assistants.</p>
            <p className="mt-4 flex gap-4">
              <Link className="underline" href="/console/chat">
                Open the console
              </Link>
              <Link className="underline" href="/doctor">
                Health check
              </Link>
              {inst?.channel !== "slack" && (
                <Link className="underline" href="/setup/slack">
                  Add Slack
                </Link>
              )}
            </p>
          </>
        )}
      </section>

      {one(sp.full) === "1" && (
        <Suspense fallback={<p role="status">Running the full platform test…</p>}>
          <FullChecks models={one(sp.models) === "1"} />
        </Suspense>
      )}
    </>
  );
}

function CheckList({ checks }: { checks: DoctorCheck[] }) {
  return (
    <ul className="mt-4 space-y-2">
      {checks.map((c) => (
        <li key={c.id}>
          <span aria-hidden>{c.status === "fail" ? "✗" : "✓"} </span>
          <b>{c.label}</b>
          <span className="sr-only">{c.status === "fail" ? " needs attention" : " ok"}</span>: {c.detail}
        </li>
      ))}
    </ul>
  );
}

async function FullChecks({ models }: { models: boolean }) {
  const checks = await runChecks({ models });
  return (
    <section aria-label="Full platform test" className="mt-6">
      <ul className="space-y-2 text-sm">
        {checks.map((c) => (
          <li key={c.name}>
            {c.ok ? "✓" : "✗"} {c.name}: <span className="whitespace-pre-wrap">{c.detail}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function NoRepo() {
  return <p className="mt-2">This deployment isn&apos;t connected to a GitHub repository. Deploy VISAAA from your own copy of the repository on Vercel, then come back.</p>;
}

async function OwnerTypeLinks({ owner, kind, label }: { owner: string; kind: "gatekeeper" | "agent"; label: string }) {
  const detected = await ownerType(owner);
  const primary = detected ?? "User";
  const other = primary === "User" ? "Organization" : "User";
  const describe = (t: "User" | "Organization") => (t === "User" ? "a personal account" : "an organization");
  return (
    <>
      <p className="mt-2">
        Your repository belongs to <b>{owner}</b>
        {detected ? `, which is ${describe(detected)}` : ""}. You need to be signed in to GitHub as an admin of {owner}.
      </p>
      <p className="mt-4">
        <a className="inline-block rounded bg-black px-4 py-2 text-white" href={`/setup/github/start?kind=${kind}&ownerType=${primary}`}>
          {label}
        </a>
      </p>
      <p className="mt-2 text-sm">
        {detected ? "Not right? " : "If "}
        {owner} is {describe(other)}
        {detected ? ": " : ", "}
        <a className="underline" href={`/setup/github/start?kind=${kind}&ownerType=${other}`}>
          use this link instead
        </a>
        .
      </p>
    </>
  );
}

function CreateGatekeeper({ owner, repoName }: { owner: string; repoName: string }) {
  return (
    <>
      <h2 id="next" className="text-xl font-semibold">
        Step 3: Create the gatekeeper app
      </h2>
      <p className="mt-2">
        The gatekeeper is a private GitHub app for {owner}/{repoName}. It checks every change your assistants suggest and only lets in what you allow. GitHub will show you a page to confirm; press <b>Create GitHub App</b>.
      </p>
      <OwnerTypeLinks owner={owner} kind="gatekeeper" label="Create the gatekeeper app" />
    </>
  );
}

export default function SetupPage({ searchParams }: { searchParams: Search }) {
  return (
    <main className="mx-auto max-w-2xl p-8 font-sans">
      <h1 className="text-2xl font-semibold">Set up VISAAA</h1>
      <p className="mt-2 text-zinc-600">One step at a time. Come back to this page whenever you like; it always shows what to do next.</p>
      <Suspense fallback={<p role="status">Checking what to do next…</p>}>
        <Wizard searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
