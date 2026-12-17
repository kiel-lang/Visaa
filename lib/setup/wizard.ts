/**
 * The setup wizard's order of steps, and which one comes next. Pure: the
 * page gathers the facts, this decides. Exactly one step is "current".
 */

export const STEPS = [
  { id: "checks", title: "Check the platform" },
  { id: "database", title: "Update the database" },
  { id: "gatekeeper-create", title: "Create the gatekeeper app" },
  { id: "gatekeeper-install", title: "Install it and become the owner" },
  { id: "agent", title: "Create and install the agent app" },
  { id: "protect", title: "Protect your main branch" },
  { id: "channel", title: "Choose where to talk to VISAAA" },
] as const;
export type StepId = (typeof STEPS)[number]["id"] | "done";

/** Steps anyone may use before the install is claimed. Everything after needs a signed-in owner. */
export const PRE_CLAIM_STEPS: readonly StepId[] = ["checks", "database", "gatekeeper-create", "gatekeeper-install"];

export type WizardFacts = {
  platformOk: boolean;
  /** null when the database can't be read. */
  pendingMigrations: string[] | null;
  gatekeeperCreated: boolean;
  claimed: boolean;
  agentInstalled: boolean;
  rulesetOk: boolean;
  setupComplete: boolean;
};

export function nextStep(f: WizardFacts): StepId {
  if (!f.platformOk) return "checks";
  if (f.pendingMigrations === null || f.pendingMigrations.length > 0) return "database";
  if (!f.claimed) return f.gatekeeperCreated ? "gatekeeper-install" : "gatekeeper-create";
  if (!f.agentInstalled) return "agent";
  if (!f.rulesetOk) return "protect";
  if (!f.setupComplete) return "channel";
  return "done";
}

export function stepIndex(id: StepId): number {
  return id === "done" ? STEPS.length : STEPS.findIndex((s) => s.id === id);
}
