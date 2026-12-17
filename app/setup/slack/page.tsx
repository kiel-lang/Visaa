import { Suspense } from "react";
import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { getSecret } from "@/lib/secrets";
import { requestBaseUrl } from "@/lib/setup/origin";
import { slackCreateAppUrl } from "@/lib/setup/slack";
import { SlackCredentialsForm } from "./form";

type Search = Promise<Record<string, string | string[] | undefined>>;

async function SlackSetup({ searchParams }: { searchParams: Search }) {
  const auth = await requireOwner();
  if (!auth.ok) {
    return (
      <p className="mt-6">
        Only the owner can add Slack.{" "}
        <a className="underline" href="/login">
          Sign in with GitHub
        </a>
        .
      </p>
    );
  }
  const sp = await searchParams;
  const [base, clientId, clientSecret, signing] = await Promise.all([
    requestBaseUrl(),
    getSecret("slack.client_id"),
    getSecret("slack.client_secret"),
    getSecret("slack.signing_secret"),
  ]);
  const saved = Boolean(clientId && clientSecret && signing);
  const error = typeof sp.error === "string" ? sp.error : null;

  return (
    <>
      {error && (
        <p role="alert" className="mt-6 rounded border border-red-700 bg-red-50 p-4">
          {error === "state" ? "That Slack link expired or was opened in another browser. Press Add to Slack again." : "Slack didn't finish connecting. Check the details you pasted, then press Add to Slack again."}
        </p>
      )}
      <ol className="mt-6 space-y-8">
        <li>
          <h2 className="text-xl font-semibold">1. Create the Slack app</h2>
          <p className="mt-2">
            This opens Slack with everything filled in. Pick your workspace, press <b>Next</b>, then <b>Create</b>.
          </p>
          <p className="mt-4">
            <a className="inline-block rounded bg-black px-4 py-2 text-white" href={slackCreateAppUrl(base)} target="_blank" rel="noreferrer">
              Create the Slack app
            </a>
          </p>
        </li>
        <li>
          <h2 className="text-xl font-semibold">2. Copy three values from Slack</h2>
          <p className="mt-2">
            In your new Slack app, open <b>Basic Information</b> and find <b>App Credentials</b>. Copy the Client ID, Client Secret and Signing Secret into the boxes below. They are stored encrypted and never shown again.
          </p>
          {saved && <p className="mt-2 text-green-800">Saved. You can paste new values to replace them.</p>}
          <SlackCredentialsForm />
        </li>
        <li>
          <h2 className="text-xl font-semibold">3. Add VISAAA to your workspace</h2>
          <p className="mt-2">Slack asks you to allow VISAAA. The Slack account you use here is linked to you, so you can approve changes from Slack.</p>
          <p className="mt-4">
            {saved ? (
              <a className="inline-block rounded bg-black px-4 py-2 text-white" href="/setup/slack/install">
                Add to Slack
              </a>
            ) : (
              <span className="text-zinc-600">Save the three values first.</span>
            )}
          </p>
        </li>
      </ol>
    </>
  );
}

export default function SlackSetupPage({ searchParams }: { searchParams: Search }) {
  return (
    <main className="mx-auto max-w-2xl p-8 font-sans">
      <p>
        <Link className="underline" href="/setup">
          Back to setup
        </Link>
      </p>
      <h1 className="mt-4 text-2xl font-semibold">Add Slack</h1>
      <Suspense fallback={<p role="status">Loading…</p>}>
        <SlackSetup searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
