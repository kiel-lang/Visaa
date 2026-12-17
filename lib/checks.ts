import "server-only";
import postgres from "postgres";
import { generateText } from "ai";
import { resolveModel, routingTable } from "@/lib/models";
import { inngest } from "@/lib/inngest";

export type Check = { name: string; ok: boolean; detail: string };

/** Names only, never values. */
function envNames(prefixes: string[]): string[] {
  return Object.keys(process.env)
    .filter((k) => prefixes.some((p) => k.startsWith(p)))
    .sort();
}

function dbUrl(): string | undefined {
  return process.env.POSTGRES_URL_NON_POOLING ?? process.env.POSTGRES_URL;
}

async function withDb<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const url = dbUrl();
  if (!url) throw new Error("no POSTGRES_URL / POSTGRES_URL_NON_POOLING");
  const sql = postgres(url, { prepare: false, max: 1, connect_timeout: 10 });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const err = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

export async function runChecks(opts: { models: boolean }): Promise<Check[]> {
  const checks: Check[] = [];

  checks.push({
    name: "Environment (names only)",
    ok: true,
    detail: [
      `supabase/postgres: ${envNames(["SUPABASE", "NEXT_PUBLIC_SUPABASE", "POSTGRES"]).join(", ") || "none"}`,
      `inngest: ${envNames(["INNGEST"]).join(", ") || "none"}`,
      `vercel: env=${process.env.VERCEL_ENV ?? "?"} repo=${process.env.VERCEL_GIT_REPO_OWNER ?? "?"}/${process.env.VERCEL_GIT_REPO_SLUG ?? "?"} prodUrl=${process.env.VERCEL_PROJECT_PRODUCTION_URL ?? "?"} oidc=${process.env.VERCEL_OIDC_TOKEN ? "yes" : "no"}`,
    ].join("\n"),
  });

  try {
    const v = await withDb((sql) => sql`select version() as v`);
    checks.push({ name: "Supabase Postgres", ok: true, detail: String(v[0].v).split(" ").slice(0, 2).join(" ") });
  } catch (e) {
    checks.push({ name: "Supabase Postgres", ok: false, detail: err(e) });
  }

  try {
    const out = await withDb(async (sql) => {
      const name = `visaaa_spike_${crypto.randomUUID()}`;
      const [{ id }] = await sql`select vault.create_secret('spike-value', ${name}) as id`;
      const [{ decrypted_secret }] =
        await sql`select decrypted_secret from vault.decrypted_secrets where id = ${id}`;
      await sql`delete from vault.secrets where id = ${id}`;
      return decrypted_secret === "spike-value";
    });
    checks.push({ name: "Supabase Vault (encrypted secrets)", ok: out, detail: out ? "create, read, delete round trip" : "value mismatch" });
  } catch (e) {
    checks.push({ name: "Supabase Vault (encrypted secrets)", ok: false, detail: err(e) });
  }

  try {
    const { ids } = await inngest.send({ name: "visaaa/spike.ping", data: { sentAt: new Date().toISOString() } });
    checks.push({ name: "Inngest send", ok: ids.length > 0, detail: `event ids: ${ids.join(", ")}` });
  } catch (e) {
    checks.push({ name: "Inngest send", ok: false, detail: err(e) });
  }

  if (opts.models) {
    // One call per candidate of a cheap task, so two providers get exercised.
    const { model: primary, fallbacks } = resolveModel({ table: routingTable(), task: "classify" });
    for (const model of [primary, ...fallbacks]) {
      try {
        const { text, usage } = await generateText({ model, prompt: "Reply with exactly: ok", maxOutputTokens: 16 });
        checks.push({ name: `AI Gateway ${model}`, ok: /ok/i.test(text), detail: `"${text.trim()}" (${usage.totalTokens ?? "?"} tokens)` });
      } catch (e) {
        checks.push({ name: `AI Gateway ${model}`, ok: false, detail: err(e) });
      }
    }
  } else {
    checks.push({ name: "AI Gateway", ok: true, detail: "skipped (add ?models=1 to run two provider calls)" });
  }

  return checks;
}
