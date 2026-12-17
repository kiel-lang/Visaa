import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isForkPullRequest, loadDenylist, mask, parseTerms, run } from "../scripts/scrub-check";

let dir: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: dir,
    stdio: "pipe",
  });

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "visaaa-scrub-"));
  git("init", "-q");
  writeFileSync(path.join(dir, ".gitignore"), "/private/\n");
  writeFileSync(path.join(dir, "a.txt"), "hello\nthis mentions ZorbleCorp here\n");
  writeFileSync(path.join(dir, "bin.dat"), Buffer.from([0, 1, 2, ...Buffer.from("zorblecorp")]));
  git("add", ".");
  git("commit", "-q", "-m", "first\n\nWork for Quuxly Ltd");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("scrub-check", () => {
  it("parses terms: trims, lowercases, drops blanks, comments and duplicates", () => {
    expect(parseTerms("  Foo \n\n# comment\nfoo\nBar\r\n")).toEqual(["foo", "bar"]);
  });

  it("masks terms by index and length, never letters", () => {
    expect(mask(["secretword"], 0)).toBe("term #1 (**********)");
  });

  it("fails loudly when no denylist is provided", () => {
    const r = run({}, dir);
    expect(r.code).toBe(1);
    expect(r.lines.join("\n")).toMatch(/denylist not provided: scan NOT run/);
  });

  it("finds terms in files and commit messages, case-insensitively, without printing them", () => {
    const r = run({ SCRUB_DENYLIST: "zorblecorp\nQUUXLY" }, dir);
    expect(r.code).toBe(1);
    const out = r.lines.join("\n");
    expect(out).toMatch(/^a\.txt:2: term #1/m);
    expect(out).toMatch(/^commit [0-9a-f]{12} message:3: term #2/m);
    expect(out).not.toMatch(/zorble|quuxly/i);
    expect(out).not.toMatch(/bin\.dat/); // binary files are skipped
  });

  it("flags a term in a file path", () => {
    mkdirSync(path.join(dir, "docs"));
    writeFileSync(path.join(dir, "docs", "zorblecorp-notes.md"), "clean\n");
    git("add", ".");
    git("commit", "-q", "-m", "notes");
    const out = run({ SCRUB_DENYLIST: "zorblecorp" }, dir).lines.join("\n");
    expect(out).toMatch(/^docs\/\*{10}-notes\.md \(path\): term #1/m);
    expect(out).not.toMatch(/zorble/i);
  });

  it("is clean when no term matches, and reads the gitignored private file", () => {
    mkdirSync(path.join(dir, "private"));
    writeFileSync(path.join(dir, "private", "denylist.txt"), "# terms\nnothing-like-this\n");
    expect(loadDenylist({}, dir)?.source).toBe("file");
    const r = run({}, dir);
    expect(r.code).toBe(0);
    expect(r.lines.at(-1)).toMatch(/clean \(1 term\(s\) from file\)/);
  });

  it("exits 0 with a visible notice only for fork pull requests", () => {
    const event = path.join(dir, "event.json");
    const write = (head: string) =>
      writeFileSync(event, JSON.stringify({ pull_request: { head: { repo: { full_name: head } }, base: { repo: { full_name: "o/r" } } } }));
    write("someone/r");
    const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event };
    expect(isForkPullRequest(env)).toBe(true);
    const r = run(env, dir);
    expect(r.code).toBe(0);
    expect(r.lines[0]).toMatch(/^::warning .*NOT run/);
    write("o/r");
    expect(run(env, dir).code).toBe(1);
  });

  it("never treats pull_request_target as a secretless fork run", () => {
    const event = path.join(dir, "event.json");
    writeFileSync(event, JSON.stringify({ pull_request: { head: { repo: { full_name: "someone/r" } }, base: { repo: { full_name: "o/r" } } } }));
    const env = { GITHUB_EVENT_NAME: "pull_request_target", GITHUB_EVENT_PATH: event };
    expect(isForkPullRequest(env)).toBe(false);
    expect(run(env, dir).code).toBe(1);
  });

  it("withholds locations, term numbers and term count when asked", () => {
    const dirty = run({ SCRUB_DENYLIST: "zorblecorp\nquuxly\nthird", SCRUB_WITHHOLD_DETAILS: "1" }, dir);
    expect(dirty.code).toBe(1);
    expect(dirty.lines).toHaveLength(1);
    expect(dirty.lines[0]).not.toMatch(/a\.txt|commit|term|#|\d/);
    const clean = run({ SCRUB_DENYLIST: "nothing-like-this", SCRUB_WITHHOLD_DETAILS: "1" }, dir);
    expect(clean).toEqual({ code: 0, lines: ["scrub: clean"] });
  });
});
