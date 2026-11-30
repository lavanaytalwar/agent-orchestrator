import type { Config } from "./config.js";
import type { Db } from "../state/db.js";

export interface CategoryStats {
  jobs: number;
  first_pass_acceptance: number | null;
  avg_rounds: number;
  avg_minutes: number;
  avg_cost_usd: number;
  avg_fix_lines: number;
}

interface JobAgg {
  worker: string;
  category: string;
  firstVerdict: string | null;
  workerRounds: number;
  minutes: number;
  cost: number;
  fixLines: number;
}

function aggregate(db: Db, since?: string): JobAgg[] {
  const jobs = db.all<{ id: string; worker: string; category: string }>(
    `SELECT id, worker, category FROM jobs WHERE EXISTS (SELECT 1 FROM qa WHERE qa.job_id = jobs.id)${since ? " AND created_at >= ?" : ""}`,
    since ? [since] : [],
  );
  const out: JobAgg[] = [];
  for (const j of jobs) {
    const rounds = db.all<{ n: number; kind: string; started_at: string | null; ended_at: string | null; cost_usd: number | null; lines_added: number | null; lines_deleted: number | null }>(
      "SELECT n, kind, started_at, ended_at, cost_usd, lines_added, lines_deleted FROM rounds WHERE job_id = ? ORDER BY n",
      [j.id],
    );
    const qa = db.all<{ n: number; verdict: string }>("SELECT n, verdict FROM qa WHERE job_id = ? ORDER BY n", [j.id]);
    const workerRounds = rounds.filter((r) => r.kind !== "qa_fix");
    const firstWorker = workerRounds[0]?.n;
    // The verdict recorded for the first worker round (QA fixes may share its review).
    const first = qa.find((q) => q.n === firstWorker) ?? qa.find((q) => firstWorker !== undefined && q.n > firstWorker && !workerRounds.some((w) => w.n > firstWorker && w.n <= q.n)) ?? null;
    out.push({
      worker: j.worker,
      category: j.category,
      firstVerdict: first?.verdict ?? null,
      workerRounds: workerRounds.length,
      minutes: workerRounds.reduce((s, r) => s + (r.started_at && r.ended_at ? (Date.parse(r.ended_at) - Date.parse(r.started_at)) / 60000 : 0), 0),
      cost: rounds.reduce((s, r) => s + (r.cost_usd ?? 0), 0),
      fixLines: rounds.filter((r) => r.kind === "qa_fix").reduce((s, r) => s + (r.lines_added ?? 0) + (r.lines_deleted ?? 0), 0),
    });
  }
  return out;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Measured stats per (worker, category) from recorded QA verdicts (§7.5, FR-RTE-4). */
export function workerStats(db: Db, since?: string): Record<string, Record<string, CategoryStats>> {
  const res: Record<string, Record<string, CategoryStats>> = {};
  const groups = new Map<string, JobAgg[]>();
  for (const a of aggregate(db, since)) {
    const k = `${a.worker}\u0000${a.category}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(a);
  }
  for (const [k, list] of groups) {
    const [worker, category] = k.split("\u0000") as [string, string];
    const withVerdict = list.filter((x) => x.firstVerdict);
    const accepted = withVerdict.filter((x) => x.firstVerdict === "accept" || x.firstVerdict === "accept_with_fixes").length;
    (res[worker] ??= {})[category] = {
      jobs: list.length,
      first_pass_acceptance: withVerdict.length ? r2(accepted / withVerdict.length) : null,
      avg_rounds: r2(list.reduce((s, x) => s + x.workerRounds, 0) / list.length),
      avg_minutes: r2(list.reduce((s, x) => s + x.minutes, 0) / list.length),
      avg_cost_usd: Math.round((list.reduce((s, x) => s + x.cost, 0) / list.length) * 10000) / 10000,
      avg_fix_lines: r2(list.reduce((s, x) => s + x.fixLines, 0) / list.length),
    };
  }
  return res;
}

export interface RoutingHint {
  category: string;
  prefer: string;
  over: string;
  gap: number;
  samples: Record<string, number>;
}

/** Measured data overrides the priors once a category has ≥ N samples and a ≥ 15-point gap (§7.5). */
export function routingHints(stats: Record<string, Record<string, CategoryStats>>, config: Config): RoutingHint[] {
  const hints: RoutingHint[] = [];
  const cats = new Set(Object.values(stats).flatMap((c) => Object.keys(c)));
  for (const cat of cats) {
    const rows = Object.entries(stats)
      .map(([w, c]) => ({ w, s: c[cat] }))
      .filter((x): x is { w: string; s: CategoryStats } => !!x.s && x.s.jobs >= config.routing.stats_min_samples && x.s.first_pass_acceptance !== null)
      .sort((a, b) => b.s.first_pass_acceptance! - a.s.first_pass_acceptance!);
    if (rows.length < 2) continue;
    const gap = rows[0]!.s.first_pass_acceptance! - rows[1]!.s.first_pass_acceptance!;
    if (gap >= config.routing.stats_override_gap) {
      hints.push({ category: cat, prefer: rows[0]!.w, over: rows[1]!.w, gap: r2(gap), samples: Object.fromEntries(rows.map((r) => [r.w, r.s.jobs])) });
    }
  }
  return hints;
}

export interface OverheadRow {
  job_id: string;
  tool_calls: number;
  approx_tokens: number;
  worker_tokens: number;
}

/** Orchestration overhead (FR-USE-7): Claude-side tool calls and result tokens per job. */
export function overheadByJob(db: Db, since?: string): OverheadRow[] {
  const calls = db.all<{ job_ids: string | null; result_chars: number }>(
    `SELECT job_ids, result_chars FROM mcp_calls${since ? " WHERE ts >= ?" : ""}`,
    since ? [since] : [],
  );
  const map = new Map<string, { calls: number; chars: number }>();
  for (const c of calls) {
    for (const id of (c.job_ids ?? "").split(",").filter(Boolean)) {
      const m = map.get(id) ?? { calls: 0, chars: 0 };
      m.calls++;
      m.chars += c.result_chars;
      map.set(id, m);
    }
  }
  const out: OverheadRow[] = [];
  for (const [id, m] of map) {
    const w = db.get<{ t: number | null }>(
      "SELECT SUM(COALESCE(tokens_in,0) + COALESCE(tokens_out,0) + COALESCE(tokens_reasoning,0)) AS t FROM rounds WHERE job_id = ?",
      [id],
    );
    out.push({ job_id: id, tool_calls: m.calls, approx_tokens: Math.round(m.chars / 4), worker_tokens: w?.t ?? 0 });
  }
  return out.sort((a, b) => a.job_id.localeCompare(b.job_id));
}
