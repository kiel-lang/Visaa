import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";

/**
 * Throwaway real Postgres for SQL tests: initdb in a temp dir, listen on a
 * free loopback port with trust auth. Binaries come from VISAAA_PG_BIN, PATH,
 * or common install locations. No Docker and no remote database involved.
 */

function findBin(): string | null {
  const candidates: string[] = [];
  if (process.env.VISAAA_PG_BIN) candidates.push(process.env.VISAAA_PG_BIN);
  for (const d of (process.env.PATH ?? "").split(path.delimiter)) candidates.push(d);
  for (const root of ["/usr/lib/postgresql", "/opt/homebrew/opt", "/usr/local/opt"]) {
    if (!existsSync(root)) continue;
    for (const v of readdirSync(root).sort().reverse()) candidates.push(path.join(root, v, "bin"));
  }
  return candidates.find((d) => d && existsSync(path.join(d, "initdb")) && existsSync(path.join(d, "pg_ctl"))) ?? null;
}

export const PG_BIN = findBin();
export const pgAvailable = PG_BIN !== null;

// CI sets VISAAA_REQUIRE_PG=1 so that missing binaries fail the run instead of
// silently skipping every database test (a skipped suite must never be green).
if (!pgAvailable && process.env.VISAAA_REQUIRE_PG === "1") {
  throw new Error("VISAAA_REQUIRE_PG=1 but no Postgres binaries (initdb, pg_ctl) were found. Set VISAAA_PG_BIN.");
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

export type TestCluster = {
  /** Create a database owned by a non-superuser (like Supabase's `postgres` user); returns its URL. */
  createDb(name: string, setupSql?: string): Promise<string>;
  stop(): Promise<void>;
};

export async function startCluster(): Promise<TestCluster> {
  if (!PG_BIN) throw new Error("no postgres binaries found");
  const dir = mkdtempSync(path.join(os.tmpdir(), "visaaa-pg-"));
  const data = path.join(dir, "data");
  const port = await freePort();
  execFileSync(path.join(PG_BIN, "initdb"), ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { stdio: "ignore" });
  execFileSync(
    path.join(PG_BIN, "pg_ctl"),
    ["-D", data, "-l", path.join(dir, "log"), "-w", "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${dir} -c fsync=off`, "start"],
    { stdio: "ignore" },
  );
  const admin = postgres(`postgres://postgres@127.0.0.1:${port}/postgres`, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE ROLE app_owner LOGIN CREATEROLE`);
  // Supabase's API roles exist before our migration runs.
  await admin.unsafe(`CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN`);
  let stopped = false;
  return {
    async createDb(name, setupSql) {
      await admin.unsafe(`CREATE DATABASE ${name} OWNER app_owner`);
      if (setupSql) {
        const s = postgres(`postgres://postgres@127.0.0.1:${port}/${name}`, { max: 1, onnotice: () => {} });
        await s.unsafe(setupSql);
        await s.end();
      }
      return `postgres://app_owner@127.0.0.1:${port}/${name}`;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await admin.end({ timeout: 2 });
      spawnSync(path.join(PG_BIN, "pg_ctl"), ["-D", data, "-m", "fast", "stop"], { stdio: "ignore" });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
