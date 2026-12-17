"use server";

import { redirect } from "next/navigation";
import { requireOwner } from "@/lib/auth";
import { completeSetup } from "@/lib/db/owners";
import { inngest } from "@/lib/inngest";
import { RELEASE_EVENT } from "@/lib/release/migrate";
import { putSecret, getSecret } from "@/lib/secrets";
import { deployedRepo } from "@/lib/setup/env";
import { canUsePreClaimStep } from "@/lib/setup/gate";
import { appTokenFromVault, applyMainRuleset } from "@/lib/setup/ruleset";
import { SlackCredentialsSchema } from "@/lib/setup/slack";

/**
 * Setup wizard buttons. Every action re-checks who may use it: the database
 * step is open until the install is claimed; the rest need a signed-in owner.
 */

async function ownerOrLogin() {
  const auth = await requireOwner();
  if (!auth.ok) redirect("/login");
  return auth;
}

/** Step 2: ask the release step to apply pending database updates. */
export async function applyUpdates(): Promise<void> {
  if (!(await canUsePreClaimStep())) redirect("/login");
  if (process.env.VERCEL_ENV !== "production") redirect("/setup?notice=updates-local");
  const auth = await requireOwner();
  await inngest.send({ name: RELEASE_EVENT, data: { requestedBy: auth.ok ? auth.githubLogin : "setup" } });
  redirect("/setup?notice=updates-started");
}

/** Step 6: create or update the ruleset on main. */
export async function protectMain(): Promise<void> {
  await ownerOrLogin();
  const repo = deployedRepo();
  const [token, appId] = await Promise.all([appTokenFromVault("gatekeeper", getSecret), getSecret("github.gatekeeper.app_id")]);
  if (!repo || !token || !appId) redirect("/setup?notice=protect-failed");
  let ok = true;
  try {
    await applyMainRuleset({ repo, gatekeeperAppId: Number(appId), token });
  } catch {
    ok = false;
  }
  redirect(ok ? "/setup?notice=protected" : "/setup?notice=protect-failed");
}

/** Step 7: finish setup in the browser. */
export async function chooseBrowser(): Promise<void> {
  await ownerOrLogin();
  await completeSetup("web");
  redirect("/console/chat");
}

export type SlackFormState = { error?: string };

/** Slack: store the signing secret and OAuth client details in Vault. */
export async function saveSlackCredentials(_prev: SlackFormState, form: FormData): Promise<SlackFormState> {
  await ownerOrLogin();
  const parsed = SlackCredentialsSchema.safeParse({
    signingSecret: form.get("signingSecret"),
    clientId: form.get("clientId"),
    clientSecret: form.get("clientSecret"),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check the values and try again." };
  await putSecret("slack.signing_secret", parsed.data.signingSecret);
  await putSecret("slack.client_id", parsed.data.clientId);
  await putSecret("slack.client_secret", parsed.data.clientSecret);
  redirect("/setup/slack?saved=1");
}
