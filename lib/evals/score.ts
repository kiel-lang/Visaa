import type { RoutingTable, Task } from "../models/schema";
import type { Check, ModelScore, RunResult } from "./types";

export function runChecks(output: string, checks: Check[]): { passed: number; total: number } {
  let passed = 0;
  const text = output.trim();
  const lower = text.toLowerCase();
  const words = text.split(/\s+/).filter(Boolean).length;
  for (const c of checks) {
    let ok = false;
    switch (c.type) {
      case "maxWords":
        ok = words <= c.n;
        break;
      case "minWords":
        ok = words >= c.n;
        break;
      case "includesAny":
        ok = c.values.some((v) => lower.includes(v.toLowerCase()));
        break;
      case "excludesAll":
        ok = c.values.every((v) => !lower.includes(v.toLowerCase()));
        break;
      case "equalsOneOf":
        ok = c.values.some((v) => normalize(v) === normalize(text));
        break;
      case "jsonFields": {
        const obj = parseJsonLoose(text);
        ok = obj !== null && Object.entries(c.fields).every(([k, v]) => normalize(String(obj[k])) === normalize(String(v)));
        break;
      }
    }
    if (ok) passed++;
  }
  return { passed, total: checks.length };
}

/** Accept a bare JSON object, or one wrapped in a ``` fence. */
export function parseJsonLoose(text: string): Record<string, unknown> | null {
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  try {
    const v = JSON.parse((m ? m[1] : text).trim());
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normalize(s: string): string {
  return s.trim().toLowerCase().replace(/[.!"'`]+$/g, "").replace(/\s+/g, " ");
}

/** Aggregate runs per (task, model). Errors count as zero quality. */
export function aggregate(results: RunResult[]): ModelScore[] {
  const groups = new Map<string, RunResult[]>();
  for (const r of results) {
    const k = `${r.task}\u0000${r.model}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.values()].map((rs) => {
    const ok = rs.filter((r) => r.ok);
    const checkRuns = ok.filter((r) => r.checksTotal > 0);
    const checkRate = checkRuns.length ? mean(checkRuns.map((r) => r.checksPassed / r.checksTotal)) : null;
    const judged = ok.flatMap((r) => r.judgeScores.map((j) => (j.score - 1) / 4));
    const judgeMean = judged.length ? mean(judged) : null;
    const parts = [checkRate, judgeMean].filter((x): x is number => x !== null);
    const okQuality = parts.length ? mean(parts) : 0;
    return {
      task: rs[0].task,
      model: rs[0].model,
      quality: round((okQuality * ok.length) / rs.length),
      checkRate: checkRate === null ? null : round(checkRate),
      judgeMean: judgeMean === null ? null : round(judgeMean),
      usdPerRun: round(mean(rs.map((r) => r.usd)), 6),
      p50Ms: median(rs.map((r) => r.ms)),
      runs: rs.length,
      errors: rs.length - ok.length,
    };
  });
}

export type Recommendation = { task: Task; current: string; proposed: string; reason: string } | { task: Task; current: string; proposed: null; reason: string };

/**
 * Propose a new primary for a task only when the evidence is clear:
 * - better quality by more than `margin`, or
 * - quality within `margin` and at least 25% cheaper.
 * Fewer than `minRuns` runs, or any errors, disqualify a challenger.
 */
export function recommend(table: RoutingTable, scores: ModelScore[], opts = { margin: 0.03, minRuns: 3 }): Recommendation[] {
  const out: Recommendation[] = [];
  for (const task of Object.keys(table.tasks) as Task[]) {
    const current = table.tasks[task].candidates[0];
    const mine = scores.filter((s) => s.task === task);
    const cur = mine.find((s) => s.model === current);
    if (!cur) {
      out.push({ task, current, proposed: null, reason: "current primary was not evaluated" });
      continue;
    }
    const challengers = mine
      .filter((s) => s.model !== current && s.runs >= opts.minRuns && s.errors === 0)
      .filter((s) => s.quality > cur.quality + opts.margin || (s.quality >= cur.quality - opts.margin && s.usdPerRun <= cur.usdPerRun * 0.75))
      .sort((a, b) => b.quality - a.quality || a.usdPerRun - b.usdPerRun);
    const best = challengers[0];
    if (!best) {
      out.push({ task, current, proposed: null, reason: `keeps ${current} (quality ${cur.quality}, $${cur.usdPerRun}/run)` });
    } else {
      const cheaper = best.usdPerRun < cur.usdPerRun ? `, ${Math.round((1 - best.usdPerRun / cur.usdPerRun) * 100)}% cheaper` : "";
      out.push({
        task,
        current,
        proposed: best.model,
        reason: `quality ${best.quality} vs ${cur.quality}${cheaper} over ${best.runs} runs`,
      });
    }
  }
  return out;
}

/** Apply recommendations: proposed model first, previous primary kept as first fallback. */
export function applyRecommendations(table: RoutingTable, recs: Recommendation[], meta: { evaluatedAt: string; scorecard: string }): RoutingTable {
  const tasks = structuredClone(table.tasks);
  for (const r of recs) {
    if (!r.proposed) continue;
    const c = tasks[r.task].candidates;
    tasks[r.task].candidates = [r.proposed, ...c.filter((m) => m !== r.proposed)];
  }
  return { ...table, source: "eval", evaluatedAt: meta.evaluatedAt, scorecard: meta.scorecard, tasks };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const round = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
}
