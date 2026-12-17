import { connection } from "next/server";
import { requireOwner } from "@/lib/auth";
import { nodeFs } from "@/lib/agents/load";
import { configuredLevel, preparePayload, utcDay, type Prepared } from "@/lib/telemetry/send";
import { effectiveLevel } from "@/lib/telemetry/settings";

export const metadata = { title: "Telemetry: see exactly what we send" };

async function load(day: string): Promise<{ level: string; prepared: Prepared | null; preview: boolean; error?: string }> {
  const fs = nodeFs(process.cwd());
  const level = effectiveLevel(configuredLevel(fs), process.env);
  try {
    if (level === "off") {
      // Nothing is sent. Show what the lowest level would send, so the owner can decide.
      return { level, prepared: await preparePayload({ day, env: process.env, fs, levelOverride: "health" }), preview: true };
    }
    return { level, prepared: await preparePayload({ day, env: process.env, fs }), preview: false };
  } catch {
    return { level, prepared: null, preview: level === "off", error: "The database is not reachable, so the report can't be built right now." };
  }
}

export default async function TelemetryPage() {
  await connection();
  const auth = await requireOwner();
  if (!auth.ok) {
    return (
      <main>
        <h1 className="text-2xl font-semibold">401 Unauthorized</h1>
      </main>
    );
  }

  const day = utcDay(new Date());
  const { level, prepared, preview, error } = await load(day);
  const payload = prepared?.status === "ready" ? prepared.payload : null;

  return (
    <main>
      <h1 className="text-2xl font-semibold">See exactly what we send</h1>
      <p className="mt-2 text-sm">
        Telemetry is <strong>{level}</strong>.{" "}
        {level === "off"
          ? "Nothing leaves this install."
          : "Once a day, the report for the previous day is written to this install's log and then sent."}
      </p>
      <p className="mt-2 text-sm text-zinc-600">
        Prompts, messages, documents, names, emails, URLs and secrets are never included at any level. The full policy is
        in DATA.md in your repository.
      </p>

      <h2 className="mt-6 text-lg font-semibold">
        {preview ? "If you turned it on at the health level, today's report would be:" : "Today's report so far:"}
      </h2>
      {error ? (
        <p className="mt-2 text-sm text-zinc-600">{error}</p>
      ) : prepared?.status === "no-installation" ? (
        <p className="mt-2 text-sm text-zinc-600">Setup hasn&apos;t finished yet, so there is nothing to report.</p>
      ) : prepared?.status === "invalid" ? (
        <p className="mt-2 text-sm text-zinc-600">
          Today&apos;s data didn&apos;t fit the public telemetry format, so it would not be sent.
        </p>
      ) : payload ? (
        <pre className="mt-2 overflow-x-auto rounded bg-zinc-100 p-4 text-xs" data-testid="telemetry-payload">
          {JSON.stringify(payload, null, 2)}
        </pre>
      ) : null}
    </main>
  );
}
