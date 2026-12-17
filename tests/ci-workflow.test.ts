import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { describe, expect, it } from "vitest";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows");

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
type Job = { steps: Step[]; env?: Record<string, string> };
type Workflow = { permissions: Record<string, string>; jobs: Record<string, Job> };

function load(file: string): Workflow {
  const doc = parseDocument(readFileSync(path.join(DIR, file), "utf8"), { uniqueKeys: true, strict: true });
  expect(doc.errors).toEqual([]);
  return doc.toJS() as Workflow;
}

describe("GitHub workflows", () => {
  const files = readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));

  it.each(files)("%s parses, is read-only by default, and pins every action by commit SHA", (file) => {
    const wf = load(file);
    expect(wf.permissions).toEqual({ contents: "read" });
    for (const [name, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps) {
        if (step.uses) expect(step.uses, `${name}: ${step.uses}`).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
      }
    }
  });

  it("ci.yml has the required jobs and the gates cannot silently skip", () => {
    const wf = load("ci.yml");
    expect(Object.keys(wf.jobs).sort()).toEqual(["build", "lint", "routing", "scrub", "test", "typecheck"]);
    expect(wf.jobs.test.env?.VISAAA_REQUIRE_PG).toBe("1");
    const typecheck = wf.jobs.typecheck.steps.map((s) => s.run ?? "");
    expect(typecheck.indexOf("npx next build")).toBeLessThan(typecheck.indexOf("npx tsc --noEmit"));
    const scrub = wf.jobs.scrub.steps;
    expect(scrub.find((s) => s.uses?.startsWith("actions/checkout"))?.with?.["fetch-depth"]).toBe(0);
    const runs = scrub.map((s) => s.run ?? "").join("\n");
    expect(runs).toMatch(/gitleaks git/);
    expect(runs).toMatch(/trufflehog git/);
    expect(runs).toMatch(/npm run scrub/);
    expect(runs).toMatch(/sha256sum -c/);
  });
});
