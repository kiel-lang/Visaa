import { z } from "zod";
import type { RoutingTable, Task } from "./schema";

/** The slice of a gateway /v1/models entry the router cares about. */
export const CatalogEntrySchema = z.object({
  id: z.string(),
  type: z.string(),
  tags: z.array(z.string()).optional().default([]),
  pricing: z
    .object({ input: z.string().optional(), output: z.string().optional() })
    .partial()
    .optional(),
});
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;

export const CatalogSchema = z.object({ data: z.array(CatalogEntrySchema) });

export const GATEWAY_MODELS_URL = "https://ai-gateway.vercel.sh/v1/models";

export async function fetchCatalog(fetchImpl: typeof fetch = fetch): Promise<CatalogEntry[]> {
  const res = await fetchImpl(GATEWAY_MODELS_URL, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`model catalog fetch failed: HTTP ${res.status}`);
  return CatalogSchema.parse(await res.json()).data;
}

export type RoutingIssue = {
  severity: "error" | "warning";
  task: Task;
  model?: string;
  message: string;
};

/**
 * Check a routing table against the live catalog. Errors mean the table must
 * not ship; warnings are worth a look but don't block.
 */
export function checkRoutingTable(table: RoutingTable, catalog: CatalogEntry[]): RoutingIssue[] {
  const byId = new Map(catalog.map((m) => [m.id, m]));
  const issues: RoutingIssue[] = [];

  for (const [task, route] of Object.entries(table.tasks) as [Task, RoutingTable["tasks"][Task]][]) {
    const lists = [route.candidates, route.hardCandidates ?? [], route.easyCandidates ?? []];
    for (const model of new Set(lists.flat())) {
      const entry = byId.get(model);
      if (!entry) {
        issues.push({ severity: "error", task, model, message: "not in the gateway catalog" });
        continue;
      }
      if (entry.type !== route.kind) {
        issues.push({ severity: "error", task, model, message: `is a ${entry.type} model; task needs ${route.kind}` });
      }
      const missing = route.requires.filter((tag) => !entry.tags.includes(tag));
      if (missing.length) {
        issues.push({ severity: "error", task, model, message: `missing capability: ${missing.join(", ")}` });
      }
      const out = perMillion(entry.pricing?.output);
      if (route.maxUsdPerMOutput !== undefined && out !== null && out > route.maxUsdPerMOutput) {
        issues.push({
          severity: "error",
          task,
          model,
          message: `output price $${out}/M is over the task ceiling $${route.maxUsdPerMOutput}/M`,
        });
      }
    }
    const providers = new Set(route.candidates.map((id) => id.split("/")[0]));
    if (route.candidates.length < 2) {
      issues.push({ severity: "warning", task, message: "only one candidate: no model fallback" });
    } else if (providers.size < 2) {
      issues.push({ severity: "warning", task, message: "all candidates share one provider: an outage takes out the task" });
    }
  }
  return issues;
}

/** Gateway prices are USD per token as strings. Return USD per million, or null. */
export function perMillion(price: string | undefined): number | null {
  if (price === undefined) return null;
  const n = Number(price);
  return Number.isFinite(n) ? Math.round(n * 1_000_000 * 1000) / 1000 : null;
}
