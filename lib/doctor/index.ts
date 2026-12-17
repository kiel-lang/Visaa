import "server-only";
import { gateway } from "ai";
import { getSql } from "@/lib/db";
import { inngest } from "@/lib/inngest";
import { pendingMigrations } from "@/lib/release/migrations";
import { getSecret } from "@/lib/secrets";
import { deployedRepo } from "@/lib/setup/env";
import { appTokenFromVault } from "@/lib/setup/ruleset";
import { runChecksWith, type DoctorCheckId, type DoctorDeps, type DoctorReport } from "./checks";

export { DOCTOR_CHECKS, doctorMap, type DoctorCheck, type DoctorCheckId, type DoctorReport, type DoctorStatus } from "./checks";

export function defaultDoctorDeps(): DoctorDeps {
  return {
    env: process.env,
    fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10_000) }),
    repo: deployedRepo(),
    getSecret,
    appToken: (kind) => appTokenFromVault(kind, getSecret),
    dbPing: async () => {
      await getSql()`SELECT 1`;
    },
    pendingMigrations: () => pendingMigrations(getSql()),
    inngestPing: async () => {
      await inngest.send({ name: "visaaa/doctor.ping", data: { at: new Date().toISOString() } });
    },
    gatewayAuthCheck: async () => {
      await gateway.getCredits();
    },
  };
}

/** Run the doctor against this deployment. Also feeds telemetry's doctor map (see doctorMap). */
export async function runDoctor(opts: { only?: readonly DoctorCheckId[]; deps?: Partial<DoctorDeps> } = {}): Promise<DoctorReport> {
  return runChecksWith({ ...defaultDoctorDeps(), ...opts.deps }, opts.only);
}
