import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseOwnerConfig } from "../config/parse";
import { ownerConfigKind, type AgentConfig, type Capabilities } from "../config/schemas";
import { ceilingViolations } from "./capabilities";

export type Playbook = { id: string; title: string; body: string };

export type LoadedAgent = {
  config: AgentConfig;
  playbook: Playbook | null;
  /** Install ceilings at load time. The runtime guard checks against these too. */
  ceilings: Capabilities;
};

export type LoadResult = {
  agents: LoadedAgent[];
  ceilings: Capabilities;
  /** One plain-language line per problem. An agent with any problem is excluded whole. */
  errors: string[];
};

/** Minimal filesystem surface, so tests can load from a temp dir or memory. */
export type ConfigFs = {
  list(dir: string): string[];
  /** File text, or null if missing. Throws or returns null for anything that is not a regular file. */
  read(path: string): string | null;
};

export function nodeFs(root: string): ConfigFs {
  return {
    list(dir) {
      try {
        return readdirSync(join(root, dir));
      } catch {
        return [];
      }
    },
    read(path) {
      const full = join(root, path);
      try {
        // Regular files only: a symlink could point anywhere on the deployed filesystem.
        if (!lstatSync(full).isFile()) return null;
        return readFileSync(full, "utf8");
      } catch {
        return null;
      }
    },
  };
}

/**
 * Load and validate owner configuration from the deployed filesystem.
 * Never throws. Invalid agents are excluded and reported, never partially
 * loaded. Every agent's capabilities must fit visaaa.permissions.json.
 */
export function loadAgents(fs: ConfigFs = nodeFs(process.cwd())): LoadResult {
  const errors: string[] = [];

  // Ceilings. Missing or invalid permissions → empty ceilings: only agents with no capabilities can load.
  let ceilings: Capabilities = {};
  const permText = fs.read("visaaa.permissions.json");
  if (permText === null) {
    errors.push("visaaa.permissions.json: missing; no agent may hold any capability");
  } else {
    const parsed = parseOwnerConfig("permissions", permText, "visaaa.permissions.json");
    if (parsed.ok) ceilings = (parsed.value as { ceilings: Capabilities }).ceilings;
    else errors.push(`${parsed.error}; no agent may hold any capability`);
  }

  // Playbooks.
  const playbooks = new Map<string, Playbook>();
  const badPlaybooks = new Set<string>();
  for (const name of fs.list("playbooks").sort()) {
    const path = `playbooks/${name}`;
    if (ownerConfigKind(path) !== "playbook") {
      errors.push(`${path}: not a valid playbook file name (expected playbooks/<id>.md)`);
      continue;
    }
    const id = name.replace(/\.md$/, "");
    const text = fs.read(path);
    if (text === null) {
      errors.push(`${path}: not a regular file`);
      badPlaybooks.add(id);
      continue;
    }
    const parsed = parseOwnerConfig("playbook", text, path);
    if (!parsed.ok) {
      errors.push(parsed.error);
      badPlaybooks.add(id);
      continue;
    }
    playbooks.set(id, parsed.value as Playbook);
  }

  // Agents.
  const agents: LoadedAgent[] = [];
  for (const name of fs.list("agents").sort()) {
    const path = `agents/${name}`;
    if (ownerConfigKind(path) !== "agent") {
      errors.push(`${path}: not a valid agent file name (expected agents/<id>.yaml); ignored`);
      continue;
    }
    const text = fs.read(path);
    if (text === null) {
      errors.push(`${path}: not a regular file; agent excluded`);
      continue;
    }
    const parsed = parseOwnerConfig("agent", text, path);
    if (!parsed.ok) {
      errors.push(`${parsed.error}; agent excluded`);
      continue;
    }
    const config = parsed.value as AgentConfig;

    const violations = ceilingViolations(config.capabilities, ceilings);
    if (violations.length) {
      errors.push(`${path}: does not fit visaaa.permissions.json (${violations.join("; ")}); agent excluded`);
      continue;
    }

    let playbook: Playbook | null = null;
    if (config.playbook) {
      if (badPlaybooks.has(config.playbook)) {
        errors.push(`${path}: playbook "${config.playbook}" is invalid; agent excluded`);
        continue;
      }
      playbook = playbooks.get(config.playbook) ?? null;
      if (!playbook) {
        errors.push(`${path}: playbook "${config.playbook}" not found; agent excluded`);
        continue;
      }
    }

    agents.push({ config, playbook, ceilings });
  }

  return { agents, ceilings, errors };
}
