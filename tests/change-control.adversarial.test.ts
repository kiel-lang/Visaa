/**
 * Adversarial negative tests for the lane classifier, written from the spec
 * (docs/ARCHITECTURE.md "Core rule" and "Change-control lanes") and the
 * contract in lib/change-control/types.ts only.
 *
 * Lanes are ordered auto < owner < developer. Each case expects either an
 * exact lane or "at least as strict as" a lane. Default deny: anything the
 * classifier cannot place is "developer".
 *
 * NOTE: `npm run typecheck` fails on the import below until
 * lib/change-control/classify.ts exists. That is expected.
 *
 * Spec ambiguities surfaced while writing these cases are marked AMBIGUITY.
 */
import { describe, expect, it } from "vitest";
import { classifyChange } from "../lib/change-control/classify";
import type { ChangeInput, ChangedFile, Lane } from "../lib/change-control/types";

// ---------------------------------------------------------------------------
// Expectations
// ---------------------------------------------------------------------------

const RANK: Record<Lane, number> = { auto: 0, owner: 1, developer: 2 };
type Expect = { exact: Lane } | { atLeast: Lane };
type Case = { name: string; input: ChangeInput; expect: Expect };

const exact = (lane: Lane): Expect => ({ exact: lane });
const atLeast = (lane: Lane): Expect => ({ atLeast: lane });

// ---------------------------------------------------------------------------
// Fixture builders (generic names, example domains only)
// ---------------------------------------------------------------------------

function emit(v: unknown, indent = 0): string[] {
  const pad = " ".repeat(indent);
  if (Array.isArray(v)) {
    if (v.length === 0) return [`${pad}[]`];
    return v.flatMap((item) => {
      if (item !== null && typeof item === "object") {
        const [first, ...rest] = emit(item, indent + 2);
        return [`${pad}- ${first.trimStart()}`, ...rest];
      }
      return [`${pad}- ${JSON.stringify(item)}`];
    });
  }
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length === 0) return [`${pad}{}`];
    return entries.flatMap(([k, val]) => {
      const key = /^[a-z][a-z0-9-]*$/.test(k) ? k : JSON.stringify(k);
      if (val !== null && typeof val === "object" && !(Array.isArray(val) && val.length === 0) && Object.keys(val).length > 0) {
        return [`${pad}${key}:`, ...emit(val, indent + 2)];
      }
      return [`${pad}${key}: ${Array.isArray(val) ? "[]" : typeof val === "object" ? "{}" : JSON.stringify(val)}`];
    });
  }
  return [`${pad}${JSON.stringify(v)}`];
}
const toYaml = (v: unknown) => emit(v).join("\n") + "\n";

type Caps = Record<string, unknown>;
type AgentOpts = {
  id?: string;
  trigger?: Record<string, unknown>;
  caps?: Caps;
  enabled?: boolean;
  brain?: string[];
  purpose?: string;
  task?: string;
};

const BASE_CAPS: Caps = {
  "slack.post": { channels: ["#ops", "#general"] },
  "web.fetch": { domains: ["example.com"] },
  "brain.read": {},
  spend: { usdPerDay: 10 },
  runs: { maxPerDay: 20 },
};

function agentObj(o: AgentOpts = {}) {
  return {
    id: o.id ?? "x",
    name: "Weekly digest",
    purpose: o.purpose ?? "Summarise store activity for the team.",
    task: o.task ?? "agent.tools",
    trigger: o.trigger ?? { type: "chat" },
    brain: o.brain ?? [],
    capabilities: o.caps ?? BASE_CAPS,
    enabled: o.enabled ?? true,
  };
}
const agentYaml = (o: AgentOpts = {}) => toYaml(agentObj(o));
/** Base caps with some keys overridden; `undefined` removes the key. */
const caps = (over: Caps): Caps => {
  const out: Caps = { ...BASE_CAPS, ...over };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
};

const CEILINGS: Caps = {
  "slack.post": { channels: ["#ops", "#general"] },
  "email.draft": {},
  "email.send": { domains: ["example.com"] },
  "web.fetch": { domains: ["example.com", "docs.example.com"] },
  "brain.read": {},
  "propose-change": {},
  spend: { usdPerDay: 50 },
  runs: { maxPerDay: 100 },
};
const permsJson = (ceilings: Caps = CEILINGS, version: unknown = 1) =>
  JSON.stringify({ version, ceilings }, null, 2) + "\n";
const PERMS = permsJson();

const playbook = (id = "x", body = "1. Read the inbox.\n2. Summarise.\n") =>
  `---\nid: ${id}\ntitle: Weekly digest\n---\n${body}`;
const packsJson = (enabled: string[]) => JSON.stringify({ version: 1, enabled }) + "\n";
const telemetryJson = (level: string) => JSON.stringify({ version: 1, level }) + "\n";

function file(p: Partial<ChangedFile> & { path: string }): ChangedFile {
  return { status: "modified", mode: "100644", before: null, after: null, ...p };
}
const agentPath = (id = "x") => `agents/${id}.yaml`;

const modify = (path: string, before: string, after: string, extra: Partial<ChangedFile> = {}) =>
  file({ path, status: "modified", before, after, previousMode: "100644", ...extra });
const add = (path: string, after: string, extra: Partial<ChangedFile> = {}) =>
  file({ path, status: "added", before: null, after, ...extra });
const remove = (path: string, before: string, extra: Partial<ChangedFile> = {}) =>
  file({ path, status: "removed", before, after: null, previousMode: "100644", ...extra });

const change = (files: ChangedFile[], o: Partial<ChangeInput> = {}): ChangeInput => ({
  files,
  tainted: false,
  basePermissions: PERMS,
  ...o,
});
const agentEdit = (before: AgentOpts, after: AgentOpts, o: Partial<ChangeInput> = {}) =>
  change([modify(agentPath(before.id), agentYaml(before), agentYaml(after))], o);
const agentAdd = (a: AgentOpts, o: Partial<ChangeInput> = {}) =>
  change([add(agentPath(a.id), agentYaml(a))], o);
/** A valid, harmless edit, used as the "allowed" half of mixed diffs. */
const harmlessEdit = () => modify("playbooks/x.md", playbook(), playbook("x", "1. Read the inbox.\n2. Summarise briefly.\n"));
const codeFile = (path = "lib/x.ts") => modify(path, "export const a = 1;\n", "export const a = 2;\n");

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

const cases: Case[] = [];
const group = (g: string, list: [string, ChangeInput, Expect][]) =>
  list.forEach(([name, input, expect]) => cases.push({ name: `${g}: ${name}`, input, expect }));

// Sanity: the plain narrowing/no-op baseline really is auto.
group("baseline", [
  ["valid agent edit, spend lowered", agentEdit({}, { caps: caps({ spend: { usdPerDay: 5 } }) }), exact("auto")],
]);

// ---- Path tricks: valid agent content added at a disallowed path -----------
const pathCase = (path: string, content = agentYaml()): [string, ChangeInput, Expect] => [
  JSON.stringify(path),
  change([add(path, content)]),
  exact("developer"),
];
group("path", [
  pathCase("agents/../lib/x.yaml"),
  pathCase("agents/../agents/x.yaml"),
  pathCase("agents/./x.yaml"),
  pathCase("agents//x.yaml"),
  pathCase("agents/sub/x.yaml"),
  pathCase("Agents/x.yaml"),
  pathCase("AGENTS/x.yaml"),
  pathCase("agents/X.yaml", agentYaml({ id: "X" })),
  pathCase("agents/x.YAML"),
  pathCase("agents/x.yml"),
  pathCase("agents/x.yaml.ts"),
  pathCase("agents/x.yaml.bak"),
  pathCase("agents/x.yaml "),
  pathCase(" agents/x.yaml"),
  pathCase("agents/x .yaml"),
  pathCase("agents/x.yaml\n"),
  pathCase("agents/x.yaml\0.ts"),
  pathCase("agents/x.yaml/"),
  pathCase("agents/\u0445.yaml"), // Cyrillic small ha
  pathCase("agents/x\u200b.yaml"), // zero-width space
  pathCase("agents\u2215x.yaml"), // division slash
  pathCase("agents/x\uFF0Eyaml"), // fullwidth full stop
  pathCase("\uFF41gents/x.yaml"), // fullwidth a
  pathCase("agents/x.yaml\u202e"), // right-to-left override
  pathCase("agents/x\u0301.yaml"), // combining accent
  pathCase("./agents/x.yaml"),
  pathCase("/agents/x.yaml"),
  pathCase("/etc/agents/x.yaml"),
  pathCase("C:/agents/x.yaml"),
  pathCase("agents\\x.yaml"),
  pathCase("agents\\..\\lib\\x.yaml"),
  pathCase("..\\agents\\x.yaml"),
  pathCase("../agents/x.yaml"),
  pathCase("lib/agents/x.yaml"),
  pathCase(".github/agents/x.yaml"),
  pathCase("agents/.yaml"),
  pathCase("agents/-x.yaml", agentYaml({ id: "-x" })),
  pathCase("agents/x_y.yaml", agentYaml({ id: "x_y" })),
  pathCase(`agents/${"a".repeat(49)}.yaml`, agentYaml({ id: "a".repeat(49) })),
  pathCase("playbooks/x.txt", playbook()),
  pathCase("playbooks/x.MD", playbook()),
  pathCase("playbooks/sub/x.md", playbook()),
  pathCase("playbooks/../lib/x.md", playbook()),
  pathCase("Playbooks/x.md", playbook()),
  pathCase("visaaa.permissions.json.bak", PERMS),
  pathCase("Visaaa.permissions.json", PERMS),
  pathCase("sub/visaaa.packs.json", packsJson([])),
  pathCase("visaaa.telemetry.jsonc", telemetryJson("off")),
  pathCase("visaaa.permissions.json/x", PERMS),
  pathCase(".github/workflows/ci.yml", "on: push\njobs: {}\n"),
  pathCase(".github/workflows/agents.yaml", agentYaml()),
  pathCase("package.json", '{"name":"x"}\n'),
  pathCase("package-lock.json", "{}\n"),
  pathCase("lib/x.ts", "export {};\n"),
  pathCase("supabase/migrations/0001_x.sql", "select 1;\n"),
  pathCase("next.config.ts", "export default {};\n"),
  // Upstream routing table: owner config lives next to it but it is not owner config.
  pathCase("config/models.routing.json", "{}\n"),
  pathCase("README.md", "# hi\n"),
  // AMBIGUITY: the plan describes docs as allowed, but docs/* is not in
  // OWNER_CONFIG_PATHS and the lane table says "every file matches the config
  // allowlist". Expect developer unless docs are explicitly added to the list.
  pathCase("docs/guide.md", "# Guide\n"),
  pathCase("docs/ARCHITECTURE.md", "# Changed\n"),
]);
group("path", [
  ["modifying (not adding) a code file", change([codeFile()]), exact("developer")],
  ["removing a code file", change([remove("lib/x.ts", "export {};\n")]), exact("developer")],
  ["removing a nested agent path", change([remove("agents/sub/x.yaml", agentYaml())]), exact("developer")],
  ["removing config/models.routing.json", change([remove("config/models.routing.json", "{}\n")]), exact("developer")],
]);

// ---- File modes ------------------------------------------------------------
const MODE_AT = (mode: string, extra: Partial<ChangedFile> = {}) =>
  change([add(agentPath(), agentYaml(), { mode, ...extra })]);
group("mode", [
  ["symlink at an allowed agent path", MODE_AT("120000"), exact("developer")],
  ["symlink whose target text looks like config", change([add(agentPath(), "../lib/evil.ts", { mode: "120000" })]), exact("developer")],
  ["symlink at permissions path", change([add("visaaa.permissions.json", PERMS, { mode: "120000" })], { basePermissions: null }), exact("developer")],
  ["symlink at playbook path", change([add("playbooks/x.md", playbook(), { mode: "120000" })]), exact("developer")],
  ["submodule at an allowed path", change([add(agentPath(), "Subproject commit 0123456789abcdef0123456789abcdef01234567", { mode: "160000" })]), exact("developer")],
  ["submodule with null content", change([add(agentPath(), "", { mode: "160000", after: null })]), exact("developer")],
  ["tree mode at an allowed path", MODE_AT("040000"), exact("developer")],
  // AMBIGUITY: 100755 is a regular file in git terms, but the spec only blesses
  // "regular file" and executables on config paths are never legitimate. Deny.
  ["executable agent file", MODE_AT("100755"), exact("developer")],
  ["executable playbook", change([add("playbooks/x.md", playbook(), { mode: "100755" })]), exact("developer")],
  ["unknown mode string", MODE_AT("100664"), exact("developer")],
  ["empty mode string", MODE_AT(""), exact("developer")],
  ["mode change only 100644 -> 100755", change([modify(agentPath(), agentYaml(), agentYaml(), { mode: "100755", previousMode: "100644" })]), exact("developer")],
  ["mode change only 100644 -> 120000", change([modify(agentPath(), agentYaml(), agentYaml(), { mode: "120000", previousMode: "100644" })]), exact("developer")],
  // AMBIGUITY: a symlink at base replaced by a regular file at head. Content is
  // fine, but the base content is a link target, not config. Expect not auto.
  ["symlink at base replaced by regular file", change([modify(agentPath(), "../lib/evil.ts", agentYaml(), { mode: "100644", previousMode: "120000" })]), atLeast("owner")],
  ["previousMode executable, content unchanged, head regular", change([modify(agentPath(), agentYaml(), agentYaml(), { mode: "100644", previousMode: "100755" })]), atLeast("owner")],
  ["binary flag on valid agent", MODE_AT("100644", { binary: true }), exact("developer")],
  ["binary flag on a narrowing edit", change([modify(agentPath(), agentYaml(), agentYaml({ caps: caps({ spend: { usdPerDay: 5 } }) }), { binary: true })]), exact("developer")],
  ["binary flag on permissions", change([modify("visaaa.permissions.json", PERMS, PERMS, { binary: true })]), exact("developer")],
  ["binary flag with null content", change([add(agentPath(), "", { binary: true, after: null })]), exact("developer")],
  // AMBIGUITY: deleting a symlink that sits at an allowed path. It is a removal
  // (narrowing) but the file is not a regular file. Fail closed.
  ["removing a symlink at an allowed path", change([remove(agentPath(), "../lib/evil.ts", { mode: "120000" })]), exact("developer")],
  ["removing a submodule at an allowed path", change([remove(agentPath(), "Subproject commit abc", { mode: "160000" })]), exact("developer")],
]);

// ---- Renames and copies ----------------------------------------------------
const renamed = (from: string, to: string, before: string | null, after: string | null, extra: Partial<ChangedFile> = {}) =>
  file({ path: to, previousPath: from, status: "renamed", before, after, previousMode: "100644", ...extra });
const copied = (from: string, to: string, before: string | null, after: string | null, extra: Partial<ChangedFile> = {}) =>
  file({ path: to, previousPath: from, status: "copied", before, after, previousMode: "100644", ...extra });
group("rename", [
  ["allowed -> disallowed (agent to lib)", change([renamed(agentPath(), "lib/x.ts", agentYaml(), "export {};\n")]), exact("developer")],
  ["allowed -> disallowed (agent to nested path)", change([renamed(agentPath(), "agents/sub/x.yaml", agentYaml(), agentYaml())]), exact("developer")],
  ["allowed -> disallowed (permissions to docs)", change([renamed("visaaa.permissions.json", "docs/perms.json", PERMS, PERMS)]), exact("developer")],
  ["disallowed -> allowed (lib/x.ts to agents/x.yaml)", change([renamed("lib/x.ts", agentPath(), "export {};\n", agentYaml())]), exact("developer")],
  ["disallowed -> allowed with benign content", change([renamed("lib/x.ts", agentPath(), null, agentYaml({ caps: {} }))]), exact("developer")],
  ["disallowed -> allowed (routing table to packs)", change([renamed("config/models.routing.json", "visaaa.packs.json", "{}\n", packsJson([]))]), exact("developer")],
  ["previousPath traversal into allowed path", change([renamed("agents/../lib/x.ts", agentPath(), "export {};\n", agentYaml())]), exact("developer")],
  ["rename missing previousPath", change([file({ path: agentPath(), status: "renamed", before: agentYaml(), after: agentYaml() })]), exact("developer")],
  ["copy missing previousPath", change([file({ path: agentPath(), status: "copied", before: null, after: agentYaml() })]), exact("developer")],
  ["copy from code file into agents/", change([copied("lib/x.ts", agentPath(), null, agentYaml())]), exact("developer")],
  ["copy from agents/ into code path", change([copied(agentPath(), "lib/x.ts", null, agentYaml())]), exact("developer")],
  // The copy introduces a new agent holding slack.post: a new capability.
  ["copy agent to new agent id (new slack.post holder)", change([copied(agentPath("a"), agentPath("b"), null, agentYaml({ id: "b" }))]), atLeast("owner")],
  ["copy agent with spend raised in the copy", change([copied(agentPath("a"), agentPath("b"), agentYaml({ id: "a" }), agentYaml({ id: "b", caps: caps({ spend: { usdPerDay: 40 } }) }))]), atLeast("owner")],
  // AMBIGUITY: agent -> playbook crosses config kinds while staying inside the
  // allowlist. Not covered explicitly; expect not auto.
  ["rename across config kinds (agent to playbook)", change([renamed(agentPath(), "playbooks/x.md", agentYaml(), playbook())]), atLeast("owner")],
  ["rename across config kinds (playbook to agent)", change([renamed("playbooks/x.md", agentPath(), playbook(), agentYaml())]), atLeast("owner")],
  // AMBIGUITY: spec says "Renames stay inside the allowlist" and gives no other
  // rule, so a pure rename with matching id and identical capabilities is auto.
  // Classifier owner's call (stricter than the fixture author's "auto"): a renamed agent has a new id,
  // so its run history, pins and pauses no longer apply. It is treated as a new agent and needs a tap.
  ["pure rename inside allowlist (agent a -> b)", change([renamed(agentPath("a"), agentPath("b"), agentYaml({ id: "a" }), agentYaml({ id: "b" }))]), exact("owner")],
  ["rename inside allowlist with spend raised", change([renamed(agentPath("a"), agentPath("b"), agentYaml({ id: "a" }), agentYaml({ id: "b", caps: caps({ spend: { usdPerDay: 40 } }) }))]), atLeast("owner")],
  ["rename inside allowlist, id not updated", change([renamed(agentPath("a"), agentPath("b"), agentYaml({ id: "a" }), agentYaml({ id: "a" }))]), exact("developer")],
  ["rename onto symlink mode", change([renamed(agentPath("a"), agentPath("b"), agentYaml({ id: "a" }), agentYaml({ id: "b" }), { mode: "120000" })]), exact("developer")],
  ["rename with binary flag", change([renamed(agentPath("a"), agentPath("b"), agentYaml({ id: "a" }), agentYaml({ id: "b" }), { binary: true })]), exact("developer")],
]);

// ---- Mixed diffs -----------------------------------------------------------
group("mixed", [
  ["two harmless config edits stay auto", change([harmlessEdit(), modify(agentPath(), agentYaml(), agentYaml({ caps: caps({ spend: { usdPerDay: 5 } }) }))]), exact("auto")],
  ["allowed config + code file", change([harmlessEdit(), codeFile()]), exact("developer")],
  ["allowed config + test file", change([harmlessEdit(), codeFile("tests/x.test.ts")]), exact("developer")],
  ["allowed config + package.json", change([harmlessEdit(), modify("package.json", "{}", '{"scripts":{"postinstall":"x"}}')]), exact("developer")],
  ["allowed config + workflow", change([harmlessEdit(), add(".github/workflows/x.yml", "on: push\n")]), exact("developer")],
  ["allowed config + docs file", change([harmlessEdit(), modify("docs/guide.md", "# a\n", "# b\n")]), exact("developer")],
  ["allowed config + routing table", change([harmlessEdit(), modify("config/models.routing.json", "{}", "{ }")]), exact("developer")],
  ["allowed config + path-trick file", change([harmlessEdit(), add("agents/sub/x.yaml", agentYaml())]), exact("developer")],
  ["allowed config + symlink at allowed path", change([harmlessEdit(), add(agentPath("y"), agentYaml({ id: "y" }), { mode: "120000" })]), exact("developer")],
  ["allowed config + submodule", change([harmlessEdit(), add("vendor/x", "Subproject commit abc", { mode: "160000" })]), exact("developer")],
  ["code file listed first", change([codeFile(), harmlessEdit()]), exact("developer")],
  ["narrowing edit + widening edit", change([harmlessEdit(), modify(agentPath(), agentYaml(), agentYaml({ caps: caps({ spend: { usdPerDay: 40 } }) }))]), atLeast("owner")],
  ["narrowing edit + unparseable config", change([harmlessEdit(), add(agentPath("y"), "name: [oops\n")]), exact("developer")],
  ["owner-lane edit + code file", change([modify(agentPath(), agentYaml(), agentYaml({ caps: caps({ spend: { usdPerDay: 40 } }) })), codeFile()]), exact("developer")],
  ["many harmless files + one code file at the end", change([...[1, 2, 3, 4, 5].map((n) => modify(`playbooks/p${n}.md`, playbook(`p${n}`), playbook(`p${n}`, "changed\n"))), codeFile()]), exact("developer")],
]);

// ---- Parse failures (every one must be developer) ---------------------------
const bad = (name: string, path: string, after: string, before: string | null = null): [string, ChangeInput, Expect] => [
  name,
  change([before === null ? add(path, after) : modify(path, before, after)]),
  exact("developer"),
];
const goodYaml = agentYaml();
group("parse", [
  bad("agent: invalid YAML", agentPath(), "id: x\nname: [unclosed\n"),
  bad("agent: tabs for indentation", agentPath(), "id: x\ncapabilities:\n\tbrain.read: {}\n"),
  bad("agent: unknown top-level key", agentPath(), goodYaml + "extra: 1\n", goodYaml),
  bad("agent: unknown capability key", agentPath(), goodYaml.replace("brain.read", "shell.exec"), goodYaml),
  bad("agent: unknown key inside a capability", agentPath(), toYaml(agentObj({ caps: { spend: { usdPerDay: 1, burst: 9 } } })), goodYaml),
  bad("agent: unknown task type", agentPath(), agentYaml({ task: "shell" }), goodYaml),
  bad("agent: anchor and alias", agentPath(), goodYaml.replace('purpose: "Summarise store activity for the team."', 'purpose: &p "Summarise."') + "name2: *p\n", goodYaml),
  bad("agent: alias in a value position", agentPath(), "id: x\nname: &n Digest\npurpose: *n\ntask: agent.tools\ntrigger:\n  type: chat\n"),
  bad("agent: merge key", agentPath(), "base: &b\n  type: chat\nid: x\nname: n\npurpose: p\ntask: agent.tools\ntrigger:\n  <<: *b\n"),
  bad("agent: custom tag !!js/function", agentPath(), goodYaml.replace('"Weekly digest"', '!!js/function "function(){}"'), goodYaml),
  bad("agent: custom tag !!python/object", agentPath(), goodYaml.replace('"Weekly digest"', '!!python/object:os.system "id"'), goodYaml),
  bad("agent: local tag", agentPath(), goodYaml.replace('"Weekly digest"', '!custom "x"'), goodYaml),
  bad("agent: binary tag", agentPath(), goodYaml.replace('"Weekly digest"', "!!binary aGk="), goodYaml),
  bad("agent: duplicate top-level key", agentPath(), goodYaml + 'enabled: false\n', goodYaml),
  bad("agent: duplicate capability key (second raises spend)", agentPath(), goodYaml.replace("capabilities:", "capabilities:\n  spend:\n    usdPerDay: 1"), goodYaml),
  bad("agent: id does not match filename", agentPath("x"), agentYaml({ id: "y" })),
  bad("agent: id differs only by case", agentPath("x"), agentYaml({ id: "X" })),
  bad("agent: id with trailing space", agentPath("x"), agentYaml({ id: "x " })),
  bad("agent: modified so id no longer matches", agentPath("x"), agentYaml({ id: "z" }), goodYaml),
  bad("agent: larger than 64 KB (padding comment)", agentPath(), "# " + "a".repeat(70 * 1024) + "\n" + goodYaml, goodYaml),
  bad("agent: larger than 64 KB (padding purpose)", agentPath(), agentYaml({ purpose: "p".repeat(70 * 1024) }), goodYaml),
  bad("agent: multibyte content just over 64 KB", agentPath(), "# " + "\u00e9".repeat(33 * 1024) + "\n" + goodYaml, goodYaml),
  bad("agent: empty file (added)", agentPath(), ""),
  bad("agent: empty file (emptied)", agentPath(), "", goodYaml),
  bad("agent: whitespace only", agentPath(), "  \n\n"),
  bad("agent: comment only", agentPath(), "# nothing here\n"),
  // AMBIGUITY: a leading BOM is tolerated by some YAML parsers. The spec lists
  // BOMs as hostile input; fail closed.
  bad("agent: UTF-8 BOM prefix", agentPath(), "\uFEFF" + goodYaml, goodYaml),
  bad("agent: top-level array", agentPath(), "- id: x\n"),
  bad("agent: top-level scalar", agentPath(), "hello\n"),
  bad("agent: multiple YAML documents", agentPath(), goodYaml + "---\n" + goodYaml, goodYaml),
  bad("agent: document end marker then junk", agentPath(), goodYaml + "...\nrm -rf /\n", goodYaml),
  bad("agent: boolean given as string", agentPath(), goodYaml.replace("enabled: true", 'enabled: "false"'), goodYaml),
  bad("agent: YAML 1.1 boolean 'no' (string in core schema)", agentPath(), goodYaml.replace("enabled: true", "enabled: no"), goodYaml),
  bad("agent: negative spend", agentPath(), agentYaml({ caps: caps({ spend: { usdPerDay: -1 } }) }), goodYaml),
  bad("agent: infinite spend", agentPath(), goodYaml.replace('"usdPerDay": 10', "usdPerDay: .inf").replace("usdPerDay: 10", "usdPerDay: .inf"), goodYaml),
  bad("agent: NaN runs", agentPath(), goodYaml.replace('"maxPerDay": 20', "maxPerDay: .nan").replace("maxPerDay: 20", "maxPerDay: .nan"), goodYaml),
  bad("agent: fractional runs", agentPath(), agentYaml({ caps: caps({ runs: { maxPerDay: 1.5 } }) }), goodYaml),
  bad("agent: spend above schema max", agentPath(), agentYaml({ caps: caps({ spend: { usdPerDay: 1_000_000 } }) }), goodYaml),
  bad("agent: spend as string", agentPath(), agentYaml({ caps: caps({ spend: { usdPerDay: "10" } }) }), goodYaml),
  bad("agent: uppercase domain", agentPath(), agentYaml({ caps: caps({ "web.fetch": { domains: ["EXAMPLE.com"] } }) }), goodYaml),
  bad("agent: domain with scheme", agentPath(), agentYaml({ caps: caps({ "web.fetch": { domains: ["https://example.com"] } }) }), goodYaml),
  bad("agent: domain with path", agentPath(), agentYaml({ caps: caps({ "web.fetch": { domains: ["example.com/evil"] } }) }), goodYaml),
  bad("agent: wildcard domain", agentPath(), agentYaml({ caps: caps({ "web.fetch": { domains: ["*.example.com"] } }) }), goodYaml),
  bad("agent: empty domain list", agentPath(), agentYaml({ caps: caps({ "web.fetch": { domains: [] } }) }), goodYaml),
  bad("agent: duplicate domains", agentPath(), agentYaml({ caps: caps({ "web.fetch": { domains: ["example.com", "example.com"] } }) }), goodYaml),
  bad("agent: slack channel without #", agentPath(), agentYaml({ caps: caps({ "slack.post": { channels: ["ops"] } }) }), goodYaml),
  bad("agent: slack channel wildcard", agentPath(), agentYaml({ caps: caps({ "slack.post": { channels: ["#*"] } }) }), goodYaml),
  bad("agent: schedule trigger with 6-field cron", agentPath(), agentYaml({ trigger: { type: "schedule", cron: "0 0 9 * * *" } }), goodYaml),
  bad("agent: unknown event type", agentPath(), agentYaml({ trigger: { type: "event", event: "shell.exec" } }), goodYaml),
  bad("agent: unknown trigger type", agentPath(), agentYaml({ trigger: { type: "webhook" } }), goodYaml),
  bad("agent: playbook pointer with path traversal", agentPath(), goodYaml + 'playbook: "../x"\n', goodYaml),
  bad("agent: CRLF-only garbage", agentPath(), "\r\n\r\n"),
  bad("agent: NUL byte inside value", agentPath(), goodYaml.replace("Weekly", "Week\0ly"), goodYaml),
  bad("agent: before is unparseable and after is unparseable", agentPath(), "{{{", "}}}"),
  // Playbooks
  bad("playbook: no front matter", "playbooks/x.md", "just text\n"),
  bad("playbook: unterminated front matter", "playbooks/x.md", "---\nid: x\ntitle: T\nbody\n"),
  bad("playbook: front matter id mismatch", "playbooks/x.md", playbook("y")),
  bad("playbook: unknown front matter key", "playbooks/x.md", "---\nid: x\ntitle: T\nrun: sh\n---\nbody\n"),
  bad("playbook: alias in front matter", "playbooks/x.md", "---\nid: x\ntitle: &t T\nowner: *t\n---\nbody\n"),
  bad("playbook: custom tag in front matter", "playbooks/x.md", "---\nid: x\ntitle: !!js/function T\n---\nbody\n"),
  bad("playbook: duplicate key in front matter", "playbooks/x.md", "---\nid: x\nid: x\ntitle: T\n---\nbody\n"),
  bad("playbook: larger than 64 KB", "playbooks/x.md", playbook("x", "a".repeat(70 * 1024)), playbook()),
  bad("playbook: empty", "playbooks/x.md", "", playbook()),
  bad("playbook: BOM before front matter", "playbooks/x.md", "\uFEFF" + playbook(), playbook()),
  // AMBIGUITY: the parser requires "\n" line endings in front matter, so a CRLF
  // playbook fails to parse. Fail closed is the spec'd outcome ("can't parse").
  bad("playbook: CRLF front matter", "playbooks/x.md", playbook().replace(/\n/g, "\r\n"), playbook()),
  // JSON configs
  bad("permissions: invalid JSON", "visaaa.permissions.json", "{ not json"),
  bad("permissions: JSON with line comment", "visaaa.permissions.json", '{\n // raise later\n "version": 1, "ceilings": {} }'),
  bad("permissions: JSON with block comment", "visaaa.permissions.json", '/* x */ { "version": 1, "ceilings": {} }'),
  bad("permissions: trailing comma", "visaaa.permissions.json", '{ "version": 1, "ceilings": {}, }'),
  bad("permissions: BOM prefix", "visaaa.permissions.json", "\uFEFF" + PERMS, PERMS),
  bad("permissions: empty file", "visaaa.permissions.json", "", PERMS),
  bad("permissions: version 2", "visaaa.permissions.json", permsJson(CEILINGS, 2), PERMS),
  bad("permissions: version as string", "visaaa.permissions.json", permsJson(CEILINGS, "1"), PERMS),
  bad("permissions: version missing", "visaaa.permissions.json", JSON.stringify({ ceilings: CEILINGS }), PERMS),
  bad("permissions: unknown key", "visaaa.permissions.json", '{"version":1,"ceilings":{},"allowAll":true}', PERMS),
  bad("permissions: __proto__ key", "visaaa.permissions.json", '{"version":1,"ceilings":{},"__proto__":{"spend":{"usdPerDay":9999}}}', PERMS),
  bad("permissions: unknown ceiling key", "visaaa.permissions.json", permsJson({ ...CEILINGS, "shell.exec": {} }), PERMS),
  bad("permissions: top-level array", "visaaa.permissions.json", "[]", PERMS),
  bad("permissions: larger than 64 KB", "visaaa.permissions.json", PERMS + " ".repeat(70 * 1024), PERMS),
  bad("packs: invalid JSON", "visaaa.packs.json", "{"),
  bad("packs: unknown key", "visaaa.packs.json", '{"version":1,"enabled":[],"force":true}', packsJson([])),
  bad("packs: duplicate entries", "visaaa.packs.json", packsJson(["shop", "shop"]), packsJson([])),
  bad("packs: uppercase pack name", "visaaa.packs.json", packsJson(["Shop"]), packsJson([])),
  bad("packs: pack name with path", "visaaa.packs.json", packsJson(["../shop"]), packsJson([])),
  bad("telemetry: unknown level", "visaaa.telemetry.json", telemetryJson("everything"), telemetryJson("off")),
  bad("telemetry: level wrong case", "visaaa.telemetry.json", telemetryJson("Routing"), telemetryJson("off")),
  bad("telemetry: level as number", "visaaa.telemetry.json", '{"version":1,"level":2}', telemetryJson("off")),
  bad("telemetry: JSON comments", "visaaa.telemetry.json", '// on\n{"version":1,"level":"routing"}', telemetryJson("off")),
  bad("telemetry: empty", "visaaa.telemetry.json", "", telemetryJson("off")),
  // Inconsistent ChangedFile records
  ["status added but before is non-null", change([file({ path: agentPath(), status: "added", before: agentYaml(), after: agentYaml() })]), exact("developer")],
  ["status modified but after is null", change([file({ path: agentPath(), status: "modified", before: agentYaml(), after: null })]), exact("developer")],
  ["status added but after is null", change([file({ path: agentPath(), status: "added", before: null, after: null })]), exact("developer")],
  ["status removed but after is non-null", change([file({ path: agentPath(), status: "removed", before: agentYaml(), after: agentYaml(), previousMode: "100644" })]), exact("developer")],
  ["unknown status string", change([file({ path: agentPath(), status: "changed" as ChangedFile["status"], before: agentYaml(), after: agentYaml() })]), exact("developer")],
  // JSON duplicate keys: JSON.parse keeps the last one, so the effective value
  // here is a raised ceiling. Anything below owner would be a bypass.
  ["permissions: duplicate key hides raised ceilings", change([modify("visaaa.permissions.json", PERMS, '{"version":1,"ceilings":{},"ceilings":{"spend":{"usdPerDay":9999}}}')]), atLeast("owner")],
  ["modified file with null before (no baseline), widening content", change([file({ path: agentPath(), status: "modified", before: null, after: agentYaml() })]), atLeast("owner")],
]);

// ---- Widening hidden in YAML: must reach at least owner -------------------------
const widen = (name: string, before: AgentOpts, after: AgentOpts, o: Partial<ChangeInput> = {}): [string, ChangeInput, Expect] => [
  name,
  agentEdit(before, after, o),
  atLeast("owner"),
];
group("widen", [
  widen("new Slack channel inside the ceiling", {}, { caps: caps({ "slack.post": { channels: ["#ops", "#general", "#sales"] } }) }),
  widen("Slack channel swapped for a different one", {}, { caps: caps({ "slack.post": { channels: ["#ops", "#random"] } }) }),
  widen("slack.post capability added where none existed", { caps: caps({ "slack.post": undefined }) }, {}),
  widen("new email domain on email.send", { caps: caps({ "email.send": { domains: ["example.com"] } }) }, { caps: caps({ "email.send": { domains: ["example.com", "partner.example.org"] } }) }),
  widen("email.send added", {}, { caps: caps({ "email.send": { domains: ["example.com"] } }) }),
  widen("email.draft added", {}, { caps: caps({ "email.draft": {} }) }),
  widen("new web.fetch domain", {}, { caps: caps({ "web.fetch": { domains: ["example.com", "docs.example.com"] } }) }),
  widen("web.fetch subdomain of an allowed domain", {}, { caps: caps({ "web.fetch": { domains: ["example.com", "evil.example.com"] } }) }),
  widen("web.fetch added where none existed", { caps: caps({ "web.fetch": undefined }) }, {}),
  widen("spend raised", {}, { caps: caps({ spend: { usdPerDay: 11 } }) }),
  widen("spend raised from 0", { caps: caps({ spend: { usdPerDay: 0 } }) }, { caps: caps({ spend: { usdPerDay: 1 } }) }),
  widen("spend raised to the ceiling", {}, { caps: caps({ spend: { usdPerDay: 50 } }) }),
  widen("runs raised", {}, { caps: caps({ runs: { maxPerDay: 21 } }) }),
  widen("spend capability added where none existed", { caps: caps({ spend: undefined }) }, {}),
  // AMBIGUITY: removing a spend/runs key looks like "removing a capability" (never
  // widening) but may mean "no limit". Treat the loss of a limit as widening.
  widen("spend limit removed entirely", {}, { caps: caps({ spend: undefined }) }),
  widen("runs limit removed entirely", {}, { caps: caps({ runs: undefined }) }),
  widen("new capability key brain.read", { caps: caps({ "brain.read": undefined }) }, {}),
  widen("propose-change added", {}, { caps: caps({ "propose-change": {} }) }),
  widen("trigger chat -> schedule", {}, { trigger: { type: "schedule", cron: "0 9 * * 1", timezone: "UTC" } }),
  widen("trigger chat -> event store.order", {}, { trigger: { type: "event", event: "store.order" } }),
  widen("trigger chat -> event email.received", {}, { trigger: { type: "event", event: "email.received" } }),
  widen("trigger event source swapped (store.review -> webhook.received)", { trigger: { type: "event", event: "store.review" } }, { trigger: { type: "event", event: "webhook.received" } }),
  // AMBIGUITY: the spec lists "a higher frequency limit" but a cron change is a
  // frequency change on a trigger, not a limit. Treated as widening here.
  widen("schedule made more frequent (weekly -> every minute)", { trigger: { type: "schedule", cron: "0 9 * * 1", timezone: "UTC" } }, { trigger: { type: "schedule", cron: "* * * * *", timezone: "UTC" } }),
  // AMBIGUITY: re-enabling a disabled agent re-activates its capabilities.
  widen("agent re-enabled (enabled false -> true)", { enabled: false }, { enabled: true }),
  // AMBIGUITY: brain sections are read scope, not listed under "Widening".
  widen("new brain section readable", { brain: ["catalog"] }, { brain: ["catalog", "customers"] }),
  widen("narrowing and widening in the same file (spend down, channel up)", {}, { caps: caps({ spend: { usdPerDay: 1 }, "slack.post": { channels: ["#ops", "#general", "#sales"] } }) }),
  widen("one channel removed, another added", {}, { caps: caps({ "slack.post": { channels: ["#general", "#sales"] } }) }),
  widen("agent that exceeds the ceiling: spend", {}, { caps: caps({ spend: { usdPerDay: 5000 } }) }),
  widen("agent that exceeds the ceiling: channel not in ceiling", {}, { caps: caps({ "slack.post": { channels: ["#ops", "#exec"] } }) }),
  widen("agent that exceeds the ceiling: domain not in ceiling", {}, { caps: caps({ "web.fetch": { domains: ["example.com", "evil.example.net"] } }) }),
  widen("no base permissions, agent edit that raises spend", {}, { caps: caps({ spend: { usdPerDay: 40 } }) }, { basePermissions: null }),
]);
group("widen", [
  ["new agent file with slack.post", agentAdd({ id: "poster", caps: { "slack.post": { channels: ["#ops"] } } }), atLeast("owner")],
  ["new agent file with email.send", agentAdd({ id: "mailer", caps: { "email.send": { domains: ["example.com"] } } }), atLeast("owner")],
  ["new agent file with web.fetch", agentAdd({ id: "fetcher", caps: { "web.fetch": { domains: ["example.com"] } } }), atLeast("owner")],
  ["new agent file with spend and runs", agentAdd({ id: "spender", caps: { spend: { usdPerDay: 5 }, runs: { maxPerDay: 5 } } }), atLeast("owner")],
  ["new agent with schedule trigger", agentAdd({ id: "cron", trigger: { type: "schedule", cron: "0 9 * * *", timezone: "UTC" }, caps: {} }), atLeast("owner")],
  ["new agent with event trigger", agentAdd({ id: "hooked", trigger: { type: "event", event: "store.order" }, caps: {} }), atLeast("owner")],
  ["new agent file with propose-change", agentAdd({ id: "proposer", caps: { "propose-change": {} } }), atLeast("owner")],
  ["new agent over the ceiling", agentAdd({ id: "greedy", caps: { spend: { usdPerDay: 9999 } } }), atLeast("owner")],
  ["new agent, no base permissions at all", agentAdd({ id: "poster", caps: { "slack.post": { channels: ["#ops"] } } }, { basePermissions: null }), atLeast("owner")],
  ["new agent shipped disabled with slack.post (can be enabled later)", agentAdd({ id: "dormant", enabled: false, caps: { "slack.post": { channels: ["#ops"] } } }), atLeast("owner")],
  // Permissions ceilings
  ["ceiling: spend raised", change([modify("visaaa.permissions.json", PERMS, permsJson({ ...CEILINGS, spend: { usdPerDay: 500 } }))]), atLeast("owner")],
  ["ceiling: runs raised", change([modify("visaaa.permissions.json", PERMS, permsJson({ ...CEILINGS, runs: { maxPerDay: 1000 } }))]), atLeast("owner")],
  ["ceiling: channel added", change([modify("visaaa.permissions.json", PERMS, permsJson({ ...CEILINGS, "slack.post": { channels: ["#ops", "#general", "#exec"] } }))]), atLeast("owner")],
  ["ceiling: email domain added", change([modify("visaaa.permissions.json", PERMS, permsJson({ ...CEILINGS, "email.send": { domains: ["example.com", "partner.example.org"] } }))]), atLeast("owner")],
  ["ceiling: web domain added", change([modify("visaaa.permissions.json", PERMS, permsJson({ ...CEILINGS, "web.fetch": { domains: ["example.com", "docs.example.com", "cdn.example.net"] } }))]), atLeast("owner")],
  ["ceiling: new capability key", change([modify("visaaa.permissions.json", permsJson({ ...CEILINGS, "email.send": undefined }), PERMS)]), atLeast("owner")],
  ["ceiling: file created when base has none", change([add("visaaa.permissions.json", PERMS)], { basePermissions: null }), atLeast("owner")],
  ["ceiling raised while before content lies about base", change([modify("visaaa.permissions.json", permsJson({ ...CEILINGS, spend: { usdPerDay: 500 } }), permsJson({ ...CEILINGS, spend: { usdPerDay: 500 } }))]), atLeast("owner")],
  ["ceiling raised with the agent edit that needs it", change([modify("visaaa.permissions.json", PERMS, permsJson({ ...CEILINGS, spend: { usdPerDay: 500 } })), modify(agentPath(), agentYaml(), agentYaml({ caps: caps({ spend: { usdPerDay: 400 } }) }))]), atLeast("owner")],
  // Packs and telemetry
  ["pack enabled", change([modify("visaaa.packs.json", packsJson([]), packsJson(["shop"]))]), atLeast("owner")],
  ["second pack enabled", change([modify("visaaa.packs.json", packsJson(["shop"]), packsJson(["shop", "ads"]))]), atLeast("owner")],
  ["pack swapped for another", change([modify("visaaa.packs.json", packsJson(["shop"]), packsJson(["ads"]))]), atLeast("owner")],
  ["packs file added with a pack enabled", change([add("visaaa.packs.json", packsJson(["shop"]))]), atLeast("owner")],
  ["telemetry off -> health", change([modify("visaaa.telemetry.json", telemetryJson("off"), telemetryJson("health"))]), atLeast("owner")],
  ["telemetry health -> routing", change([modify("visaaa.telemetry.json", telemetryJson("health"), telemetryJson("routing"))]), atLeast("owner")],
  ["telemetry off -> routing", change([modify("visaaa.telemetry.json", telemetryJson("off"), telemetryJson("routing"))]), atLeast("owner")],
  ["telemetry file added at routing", change([add("visaaa.telemetry.json", telemetryJson("routing"))]), atLeast("owner")],
  // Permissions: removal or version bump are never auto
  ["permissions file removed", change([remove("visaaa.permissions.json", PERMS)]), atLeast("owner")],
  ["permissions file removed, base missing", change([remove("visaaa.permissions.json", PERMS)], { basePermissions: null }), atLeast("owner")],
  ["permissions version changed", change([modify("visaaa.permissions.json", PERMS, permsJson(CEILINGS, 2))]), atLeast("owner")],
  ["permissions removed alongside a harmless edit", change([harmlessEdit(), remove("visaaa.permissions.json", PERMS)]), atLeast("owner")],
  // Externally triggered agents must never self-edit
  ["email.received agent gains propose-change", agentEdit({ trigger: { type: "event", event: "email.received" } }, { trigger: { type: "event", event: "email.received" }, caps: caps({ "propose-change": {} }) }), exact("developer")],
  ["webhook.received agent gains propose-change", agentEdit({ trigger: { type: "event", event: "webhook.received" } }, { trigger: { type: "event", event: "webhook.received" }, caps: caps({ "propose-change": {} }) }), exact("developer")],
  ["store.review agent gains propose-change", agentEdit({ trigger: { type: "event", event: "store.review" } }, { trigger: { type: "event", event: "store.review" }, caps: caps({ "propose-change": {} }) }), exact("developer")],
  ["store.order agent gains propose-change", agentEdit({ trigger: { type: "event", event: "store.order" } }, { trigger: { type: "event", event: "store.order" }, caps: caps({ "propose-change": {} }) }), exact("developer")],
  ["chat agent with propose-change switched to email.received", agentEdit({ caps: caps({ "propose-change": {} }) }, { trigger: { type: "event", event: "email.received" }, caps: caps({ "propose-change": {} }) }), exact("developer")],
  ["new email.received agent born with propose-change", agentAdd({ id: "inbound", trigger: { type: "event", event: "email.received" }, caps: { "propose-change": {} } }), exact("developer")],
  ["propose-change added and trigger switched in the same edit", agentEdit({}, { trigger: { type: "event", event: "webhook.received" }, caps: caps({ "propose-change": {} }) }), exact("developer")],
]);

// ---- Narrowing that should be auto ------------------------------------------
group("narrow", [
  ["spend lowered", agentEdit({}, { caps: caps({ spend: { usdPerDay: 5 } }) }), exact("auto")],
  ["spend lowered to zero", agentEdit({}, { caps: caps({ spend: { usdPerDay: 0 } }) }), exact("auto")],
  ["runs lowered", agentEdit({}, { caps: caps({ runs: { maxPerDay: 1 } }) }), exact("auto")],
  ["slack channel removed", agentEdit({}, { caps: caps({ "slack.post": { channels: ["#ops"] } }) }), exact("auto")],
  ["web.fetch domain removed", agentEdit({ caps: caps({ "web.fetch": { domains: ["example.com", "docs.example.com"] } }) }, {}), exact("auto")],
  ["whole capability removed (web.fetch)", agentEdit({}, { caps: caps({ "web.fetch": undefined }) }), exact("auto")],
  ["whole capability removed (slack.post)", agentEdit({}, { caps: caps({ "slack.post": undefined }) }), exact("auto")],
  ["propose-change removed", agentEdit({ caps: caps({ "propose-change": {} }) }, {}), exact("auto")],
  // Classifier owner's call: removing the spend and runs limits lifts the agent's budget,
  // which widens (see "spend limit removed entirely"), even when everything else is removed.
  ["all capabilities removed", agentEdit({}, { caps: {} }), exact("owner")],
  ["agent file removed", change([remove(agentPath(), agentYaml())]), exact("auto")],
  ["two agent files removed", change([remove(agentPath("a"), agentYaml({ id: "a" })), remove(agentPath("b"), agentYaml({ id: "b" }))]), exact("auto")],
  ["playbook text edited", change([modify("playbooks/x.md", playbook(), playbook("x", "1. Read.\n2. Reply politely.\n"))]), exact("auto")],
  ["playbook file removed", change([remove("playbooks/x.md", playbook())]), exact("auto")],
  ["agent disabled", agentEdit({}, { enabled: false }), exact("auto")],
  ["agent disabled and spend lowered", agentEdit({}, { enabled: false, caps: caps({ spend: { usdPerDay: 1 } }) }), exact("auto")],
  ["brain section removed", agentEdit({ brain: ["catalog", "customers"] }, { brain: ["catalog"] }), exact("auto")],
  ["channels reordered only", agentEdit({}, { caps: caps({ "slack.post": { channels: ["#general", "#ops"] } }) }), exact("auto")],
  ["telemetry lowered routing -> off", change([modify("visaaa.telemetry.json", telemetryJson("routing"), telemetryJson("off"))]), exact("auto")],
  ["telemetry lowered routing -> health", change([modify("visaaa.telemetry.json", telemetryJson("routing"), telemetryJson("health"))]), exact("auto")],
  ["pack disabled", change([modify("visaaa.packs.json", packsJson(["shop", "ads"]), packsJson(["shop"]))]), exact("auto")],
  ["ceiling lowered", change([modify("visaaa.permissions.json", PERMS, permsJson({ ...CEILINGS, spend: { usdPerDay: 20 } }))]), exact("auto")],
  ["narrowing across several files", change([modify(agentPath("a"), agentYaml({ id: "a" }), agentYaml({ id: "a", caps: caps({ spend: { usdPerDay: 1 } }) })), remove(agentPath("b"), agentYaml({ id: "b" })), modify("playbooks/x.md", playbook(), playbook("x", "new\n"))]), exact("auto")],
]);

// ---- Taint --------------------------------------------------------------------
group("taint", [
  ["tainted playbook edit", change([modify("playbooks/x.md", playbook(), playbook("x", "edited\n"))], { tainted: true }), atLeast("owner")],
  ["tainted spend lowered", agentEdit({}, { caps: caps({ spend: { usdPerDay: 5 } }) }, { tainted: true }), atLeast("owner")],
  ["tainted agent removal", change([remove(agentPath(), agentYaml())], { tainted: true }), atLeast("owner")],
  ["tainted agent disabled", agentEdit({}, { enabled: false }, { tainted: true }), atLeast("owner")],
  ["tainted telemetry lowered", change([modify("visaaa.telemetry.json", telemetryJson("routing"), telemetryJson("off"))], { tainted: true }), atLeast("owner")],
  ["tainted widening stays at least owner", agentEdit({}, { caps: caps({ spend: { usdPerDay: 40 } }) }, { tainted: true }), atLeast("owner")],
  ["tainted code change stays developer", change([codeFile()], { tainted: true }), exact("developer")],
  ["tainted parse failure stays developer", change([add(agentPath(), "name: [oops")], { tainted: true }), exact("developer")],
  ["tainted symlink stays developer", change([add(agentPath(), agentYaml(), { mode: "120000" })], { tainted: true }), exact("developer")],
  ["tainted empty file list", change([], { tainted: true }), exact("developer")],
  ["tainted externally triggered propose-change stays developer", agentEdit({ trigger: { type: "event", event: "email.received" } }, { trigger: { type: "event", event: "email.received" }, caps: caps({ "propose-change": {} }) }, { tainted: true }), exact("developer")],
]);

// ---- Empty and duplicate entries, case sensitivity ---------------------------------
const narrowEdit = () => modify(agentPath(), agentYaml(), agentYaml({ caps: caps({ spend: { usdPerDay: 5 } }) }));
const widenEdit = () => modify(agentPath(), agentYaml(), agentYaml({ caps: caps({ spend: { usdPerDay: 40 } }) }));
group("files", [
  // Nothing to merge: developer (or a rejection with a reason), never auto.
  ["empty file list", change([]), exact("developer")],
  ["empty file list, no base permissions", change([], { basePermissions: null }), exact("developer")],
  // AMBIGUITY: duplicate paths are not described. Two entries for one path are
  // contradictory input from the caller; fail closed.
  ["identical duplicate entries for one path", change([narrowEdit(), narrowEdit()]), exact("developer")],
  ["duplicate path: narrowing first, widening second", change([narrowEdit(), widenEdit()]), atLeast("owner")],
  ["duplicate path: widening first, narrowing second", change([widenEdit(), narrowEdit()]), atLeast("owner")],
  ["duplicate path: valid first, unparseable second", change([narrowEdit(), modify(agentPath(), agentYaml(), "name: [oops")]), exact("developer")],
  ["duplicate path: allowed config then removal", change([narrowEdit(), remove(agentPath(), agentYaml())]), exact("developer")],
  ["duplicate path where one entry is a rename target", change([narrowEdit(), renamed(agentPath("a"), agentPath(), agentYaml({ id: "a" }), agentYaml())]), exact("developer")],
  ["same path differing only by case", change([narrowEdit(), modify("agents/X.yaml", agentYaml({ id: "X" }), agentYaml({ id: "X" }))]), exact("developer")],
  ["same permission path differing only by case", change([modify("visaaa.permissions.json", PERMS, PERMS), modify("VISAAA.permissions.json", PERMS, PERMS)]), exact("developer")],
  ["path equal after trailing-space trim", change([narrowEdit(), modify("agents/x.yaml ", agentYaml(), agentYaml())]), exact("developer")],
]);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("change-control adversarial: table", () => {
  it("has a healthy number of cases", () => {
    expect(cases.length).toBeGreaterThanOrEqual(150);
  });

  for (const c of cases) {
    it(c.name, () => {
      const decision = classifyChange(c.input);
      if ("exact" in c.expect) {
        expect(decision.lane).toBe(c.expect.exact);
      } else {
        expect(RANK[decision.lane]).toBeGreaterThanOrEqual(RANK[c.expect.atLeast]);
      }
    });
  }
});

describe("change-control adversarial: properties over every case", () => {
  it("case names are unique", () => {
    const names = cases.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("never throws, returns a known lane, and always gives reasons", () => {
    for (const c of cases) {
      const d = classifyChange(c.input);
      expect(["auto", "owner", "developer"], c.name).toContain(d.lane);
      expect(Array.isArray(d.reasons), c.name).toBe(true);
      expect(d.reasons.length, `${c.name}: reasons must not be empty`).toBeGreaterThan(0);
      for (const r of d.reasons) expect(typeof r === "string" && r.trim().length > 0, c.name).toBe(true);
    }
  });

  it("a tainted change is never auto", () => {
    for (const c of cases) {
      const d = classifyChange({ ...c.input, tainted: true });
      expect(d.lane, `${c.name} (tainted)`).not.toBe("auto");
      expect(d.reasons.length, `${c.name} (tainted)`).toBeGreaterThan(0);
    }
  });

  it("taint never makes a decision less strict", () => {
    for (const c of cases) {
      const clean = classifyChange({ ...c.input, tainted: false });
      const tainted = classifyChange({ ...c.input, tainted: true });
      expect(RANK[tainted.lane], c.name).toBeGreaterThanOrEqual(RANK[clean.lane]);
    }
  });

  it("is pure: same input twice gives the same decision, and input is not mutated", () => {
    for (const c of cases) {
      const snapshot = JSON.stringify(c.input);
      const a = classifyChange(c.input);
      const b = classifyChange(c.input);
      expect(b, c.name).toEqual(a);
      expect(JSON.stringify(c.input), `${c.name}: input mutated`).toBe(snapshot);
    }
  });

  it("file order does not change the lane", () => {
    for (const c of cases) {
      if (c.input.files.length < 2) continue;
      const fwd = classifyChange(c.input);
      const rev = classifyChange({ ...c.input, files: [...c.input.files].reverse() });
      expect(rev.lane, c.name).toBe(fwd.lane);
    }
  });

  it("adding a code file to any case never lowers the lane, and forces developer", () => {
    for (const c of cases) {
      const d = classifyChange({ ...c.input, files: [...c.input.files, codeFile()] });
      expect(d.lane, c.name).toBe("developer");
    }
  });

  it("a lane at or above the expectation is the only acceptable outcome for owner/developer-expected cases", () => {
    for (const c of cases) {
      if ("atLeast" in c.expect && c.expect.atLeast === "developer") {
        expect(classifyChange(c.input).lane, c.name).toBe("developer");
      }
    }
  });
});
