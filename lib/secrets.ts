import "server-only";
import postgres from "postgres";

/**
 * Secrets live in Supabase Vault, encrypted at rest. Only control code
 * imports this module. Names are namespaced like "github.gatekeeper.private_key".
 * Values are never logged.
 *
 * TODO(integration): run through lib/db withRole("visaaa_control") once the
 * DB layer lands, instead of the connection's default role.
 */
let sql: postgres.Sql | undefined;
function db() {
  const url = process.env.POSTGRES_URL_NON_POOLING ?? process.env.POSTGRES_URL;
  if (!url) throw new Error("No database connection configured (POSTGRES_URL).");
  sql ??= postgres(url, { prepare: false, max: 2 });
  return sql;
}

const NAME = /^[a-z0-9][a-z0-9._-]{2,127}$/;

export async function putSecret(name: string, value: string): Promise<void> {
  if (!NAME.test(name)) throw new Error("invalid secret name");
  const s = db();
  await s.begin(async (tx) => {
    const [row] = await tx<{ id: string }[]>`select id from vault.secrets where name = ${`visaaa.${name}`} for update`;
    if (row) await tx`select vault.update_secret(${row.id}::uuid, ${value})`;
    else await tx`select vault.create_secret(${value}, ${`visaaa.${name}`})`;
  });
}

export async function getSecret(name: string): Promise<string | null> {
  if (!NAME.test(name)) throw new Error("invalid secret name");
  const [row] = await db()<{ decrypted_secret: string }[]>`
    select decrypted_secret from vault.decrypted_secrets where name = ${`visaaa.${name}`} limit 1`;
  return row?.decrypted_secret ?? null;
}
