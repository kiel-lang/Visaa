import { parseDocument } from "yaml";
import { z } from "zod";
import {
  AgentConfigSchema,
  PacksSchema,
  PermissionsSchema,
  PlaybookFrontMatterSchema,
  TelemetryConfigSchema,
  type OwnerConfigKind,
} from "./schemas";

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

const MAX_BYTES = 64 * 1024;

/**
 * Parse owner config text. YAML is parsed in its safest mode: no custom tags,
 * no merge keys, bounded aliases. Returns errors instead of throwing.
 */
export function parseOwnerConfig(kind: OwnerConfigKind, text: string, path: string) {
  if (Buffer.byteLength(text, "utf8") > MAX_BYTES) return fail(`${path}: larger than 64 KB`);
  if (text.startsWith("\uFEFF")) return fail(`${path}: starts with a byte-order mark`);
  if (text.includes("\u0000")) return fail(`${path}: contains a NUL byte`);
  try {
    switch (kind) {
      case "agent": {
        const raw = strictYaml(text);
        const result = AgentConfigSchema.safeParse(raw);
        if (!result.success) return fail(`${path}: ${z.prettifyError(result.error)}`);
        const expected = path.replace(/^agents\//, "").replace(/\.yaml$/, "");
        if (result.data.id !== expected) return fail(`${path}: id "${result.data.id}" must match the file name`);
        return ok(result.data);
      }
      case "playbook": {
        const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
        if (!m) return fail(`${path}: missing front matter`);
        const raw = strictYaml(m[1]);
        const result = PlaybookFrontMatterSchema.safeParse(raw);
        if (!result.success) return fail(`${path}: ${z.prettifyError(result.error)}`);
        const expected = path.replace(/^playbooks\//, "").replace(/\.md$/, "");
        if (result.data.id !== expected) return fail(`${path}: id must match the file name`);
        return ok({ ...result.data, body: text.slice(m[0].length) });
      }
      case "permissions":
        return json(PermissionsSchema, text, path);
      case "packs":
        return json(PacksSchema, text, path);
      case "telemetry":
        return json(TelemetryConfigSchema, text, path);
    }
  } catch (e) {
    return fail(`${path}: ${e instanceof Error ? e.message : "unparseable"}`);
  }
}

/**
 * YAML in its narrowest form: core schema, no merge keys, no aliases, unique
 * keys, and any warning (e.g. an unresolved custom tag such as !!js/function)
 * is an error. Non-finite numbers (.nan, .inf) are rejected.
 */
function strictYaml(text: string): unknown {
  const doc = parseDocument(text, { schema: "core", merge: false, uniqueKeys: true, strict: true, prettyErrors: false });
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) throw new Error(problem.message.split("\n")[0]);
  if (/(^|[\s:[,{])!/.test(text)) throw new Error("tags are not allowed");
  const value = doc.toJS({ maxAliasCount: 0 });
  assertFinite(value);
  return value;
}

function assertFinite(v: unknown): void {
  if (typeof v === "number" && !Number.isFinite(v)) throw new Error("non-finite numbers are not allowed");
  if (Array.isArray(v)) v.forEach(assertFinite);
  else if (v && typeof v === "object") Object.values(v).forEach(assertFinite);
}

function json<T>(schema: z.ZodType<T>, text: string, path: string): ParseResult<T> {
  const result = schema.safeParse(JSON.parse(text));
  return result.success ? ok(result.data) : fail(`${path}: ${z.prettifyError(result.error)}`);
}

const ok = <T>(value: T): ParseResult<T> => ({ ok: true, value });
const fail = (error: string): ParseResult<never> => ({ ok: false, error });
