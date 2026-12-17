/**
 * Scrub gate: fail if any denylisted term appears in a tracked file (path or
 * content) or in any commit message, case-insensitively.
 *
 *   npm run scrub
 *
 * Terms come from env SCRUB_DENYLIST (newline-separated, an Actions secret) or
 * the gitignored private/denylist.txt. Blank lines and lines starting with #
 * are ignored. Findings print as file:line with the term masked, so the log
 * never repeats a term.
 *
 * No denylist means the scan did not run, and that is a failure: a skipped
 * scan must never look green. The one exception is CI's pull_request run for
 * a fork, which cannot read repository secrets; it exits 0 with a visible
 * notice, and the required "scrub denylist" check (.github/workflows/
 * scrub-denylist.yml, which runs this file from main with the secret against
 * the PR's files as data) is what actually gates the merge.
 *
 * SCRUB_WITHHOLD_DETAILS=1 prints only a pass/fail summary: no locations, term
 * numbers or term count. Used where an untrusted author can read the log, so a
 * fork PR cannot learn which of its guesses are on the list or where.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const DENYLIST_FILE = "private/denylist.txt";

export type Finding = { where: string; line: number; term: number };
export type Denylist = { terms: string[]; source: "env" | "file" } | null;

/** Parse newline-separated terms. Lowercased, trimmed, deduped, comments and blanks dropped. */
export function parseTerms(text: string): string[] {
  const terms = text
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !t.startsWith("#"))
    .map((t) => t.toLowerCase());
  return [...new Set(terms)];
}

export function loadDenylist(env: Record<string, string | undefined>, root: string): Denylist {
  const fromEnv = parseTerms(env.SCRUB_DENYLIST ?? "");
  if (fromEnv.length > 0) return { terms: fromEnv, source: "env" };
  const file = path.join(root, DENYLIST_FILE);
  if (existsSync(file)) {
    const fromFile = parseTerms(readFileSync(file, "utf8"));
    if (fromFile.length > 0) return { terms: fromFile, source: "file" };
  }
  return null;
}

/** Mask a term for logs: its index and length only, never its letters. */
export function mask(terms: string[], index: number): string {
  return `term #${index + 1} (${"*".repeat(Math.min(terms[index].length, 12))})`;
}

/** Replace every term inside a location string (a path can contain a term too). */
export function redact(where: string, terms: string[]): string {
  let out = where;
  for (const t of terms) {
    let i: number;
    while ((i = out.toLowerCase().indexOf(t)) !== -1) out = out.slice(0, i) + "*".repeat(t.length) + out.slice(i + t.length);
  }
  return out;
}

/** Find every term in a text. Lines are 1-based; line 0 means "the name itself". */
export function scanText(terms: string[], where: string, text: string): Finding[] {
  const findings: Finding[] = [];
  const lines = text.toLowerCase().split("\n");
  lines.forEach((l, i) => {
    terms.forEach((t, ti) => {
      if (l.includes(t)) findings.push({ where, line: i + 1, term: ti });
    });
  });
  return findings;
}

function git(root: string, args: string[]): Buffer {
  return execFileSync("git", args, { cwd: root, maxBuffer: 1024 * 1024 * 1024 });
}

/** Scan tracked file paths and contents, and every commit message reachable from any ref. */
export function scanRepo(terms: string[], root: string): Finding[] {
  const findings: Finding[] = [];
  const files = git(root, ["ls-files", "-z"]).toString("utf8").split("\0").filter(Boolean);
  for (const f of files) {
    findings.push(...scanText(terms, `${f} (path)`, f).map((x) => ({ ...x, line: 0 })));
    const full = path.join(root, f);
    let buf: Buffer;
    try {
      buf = readFileSync(full);
    } catch {
      continue; // deleted in the working tree, or a submodule directory
    }
    if (buf.includes(0)) continue; // binary
    findings.push(...scanText(terms, f, buf.toString("utf8")));
  }
  const log = git(root, ["log", "--all", "--format=%H%x1f%B%x1e"]).toString("utf8");
  for (const rec of log.split("\x1e")) {
    const [sha, body] = rec.replace(/^\n/, "").split("\x1f");
    if (!sha || body === undefined) continue;
    findings.push(...scanText(terms, `commit ${sha.slice(0, 12)} message`, body));
  }
  return findings;
}

/**
 * True for a pull_request event whose head repo is not this repo (a fork: no
 * secrets). Exactly "pull_request": pull_request_target has the secret, so a
 * missing denylist there is a real failure.
 */
export function isForkPullRequest(env: Record<string, string | undefined>): boolean {
  if (env.GITHUB_EVENT_NAME !== "pull_request" || !env.GITHUB_EVENT_PATH) return false;
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as {
      pull_request?: { head?: { repo?: { full_name?: string } | null }; base?: { repo?: { full_name?: string } } };
    };
    const head = event.pull_request?.head?.repo?.full_name;
    const base = event.pull_request?.base?.repo?.full_name;
    return Boolean(base) && head !== base;
  } catch {
    return false;
  }
}

export type RunResult = { code: number; lines: string[] };

export function run(env: Record<string, string | undefined>, root: string): RunResult {
  const denylist = loadDenylist(env, root);
  if (!denylist) {
    if (isForkPullRequest(env)) {
      return {
        code: 0,
        lines: [
          "::warning title=Scrub scan NOT run::Pull request from a fork: the denylist secret is not available here, so this scan did not run. The required \"scrub denylist\" check runs it instead.",
        ],
      };
    }
    return { code: 1, lines: [`denylist not provided: scan NOT run (set SCRUB_DENYLIST or create ${DENYLIST_FILE})`] };
  }
  const findings = scanRepo(denylist.terms, root);
  if (env.SCRUB_WITHHOLD_DETAILS === "1") {
    return findings.length
      ? {
          code: 1,
          lines: [
            "scrub: denylisted text found; details withheld because this log is public. A maintainer can see them by running npm run scrub locally on this branch.",
          ],
        }
      : { code: 0, lines: ["scrub: clean"] };
  }
  const lines = findings.map((f) => `${redact(f.where, denylist.terms)}${f.line ? `:${f.line}` : ""}: ${mask(denylist.terms, f.term)}`);
  lines.push(
    findings.length
      ? `scrub: ${findings.length} finding(s) across ${denylist.terms.length} term(s) from ${denylist.source}`
      : `scrub: clean (${denylist.terms.length} term(s) from ${denylist.source})`,
  );
  return { code: findings.length ? 1 : 0, lines };
}

if (process.argv[1] && /scrub-check\.ts$/.test(process.argv[1])) {
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).toString("utf8").trim();
  const result = run(process.env, root);
  for (const l of result.lines) console.log(l);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Scrub\n\n${result.lines.map((l) => `- ${l.replace(/^::\w+ title=[^:]+::/, "")}`).join("\n")}\n`);
  }
  process.exit(result.code);
}
