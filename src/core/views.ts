import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { Ctx } from "./context.js";
import type { JobRow, RoundRow } from "./types.js";
import { WAIT_DONE_STATUSES } from "./types.js";
import { OrchError } from "./errors.js";
import { blockedBy, tick } from "./scheduler.js";
import { getJob, getRound, getRounds, headCheckpoint, latestRound, latestWorkerRound, previousCheckpoint, requireJob, roundBrief, roundReport } from "./store.js";
import { fixBudget, pendingPaths } from "./jobs.js";
import { suggestWorkers } from "./routing.js";
import { diffPatch, diffStat, totals } from "../git/diff.js";
import { redact } from "../security/redact.js";
import { ensureDir, exists, readText, tailFile } from "../util/fsx.js";
import { checksDir, jobDir, roundDir } from "../util/paths.js";
import { minutesBetween, round2, truncate, truncateHead, untrusted } from "../util/text.js";
import { sleep } from "../util/proc.js";

/** Suggested next step per error class (§12.4). */
export const ERROR_HELP: Record<string, { likely_cause: string; next_step: string }> = {
  rate_limited: { likely_cause: "The worker's plan or provider rate/usage limit was hit.", next_step: "Reroute to a suggested worker, or wait until the cooldown ends." },
  budget_exhausted: { likely_cause: "Provider credits or the local monthly cap are exhausted.", next_step: "Reroute to codex, or ask the user about adding credits / overriding the cap." },
  auth: { likely_cause: "The worker CLI is not logged in or its credential is invalid.", next_step: "Ask the user to run `codex login` / `opencode auth login`; reroute meanwhile." },
  model_unavailable: { likely_cause: "The configured model id is wrong or not available for the account.", next_step: "Fix the model id in ~/.orchestrator/config.yaml (`orch doctor` lists valid ids)." },
  context_overflow: { likely_cause: "The task exceeded the model's context window.", next_step: "Split the task into smaller jobs." },
  timeout: { likely_cause: "The round ran past its hard timeout.", next_step: "Split the task or revise with a larger timeout_min (partial edits were checkpointed)." },
  stalled: { likely_cause: "The worker stopped producing events.", next_step: "Revise to retry (partial edits were checkpointed), split the task, or reroute." },
  worker_crash: { likely_cause: "The worker process exited abnormally or its runner died.", next_step: "Retry with revise_job, or reroute to another worker." },
  setup_failed: { likely_cause: "A project setup command failed in the fresh worktree.", next_step: "Fix the setup commands in .orchestrator.yml (see setup.log), then dispatch again." },
  invalid_report: { likely_cause: "The worker's final report was missing or invalid even after one repair turn.", next_step: "QA from the git facts (get_diff, run_checks); the report is unavailable." },
  cancelled: { likely_cause: "The job was cancelled.", next_step: "finalize_job(action='discard') to clean up, or dispatch again." },
};

export interface JobBrief {
  job_id: string;
  title: string;
  worker: string;
  status: string;
  round: number;
  elapsed_min: number;
  error_class?: string;
  report_status?: string;
  files_changed?: number;
  flags?: string[];
  blocked_by?: string;
}

export function jobBrief(ctx: Ctx, job: JobRow): JobBrief {
  const last = latestRound(ctx.db, job.id);
  const lw = latestWorkerRound(ctx.db, job.id);
  const brief = roundBrief(lw);
  const report = roundReport(lw);
  const b: JobBrief = {
    job_id: job.id, title: job.title, worker: job.worker, status: job.status, round: last?.n ?? 0,
    elapsed_min: round2(minutesBetween(job.created_at, job.finalized_at ?? (WAIT_DONE_STATUSES.includes(job.status) ? lw?.ended_at ?? job.updated_at : null))),
  };
  if (lw?.error_class) b.error_class = lw.error_class;
  if (report) b.report_status = report.status;
  if (brief) {
    b.files_changed = brief.totals.files;
    const flags: string[] = [];
    if (brief.scope_violations.length) flags.push(`scope_violations:${brief.scope_violations.length}`);
    for (const [k, v] of Object.entries(brief.red_flag_counts)) if (k !== "out_of_scope") flags.push(`${k}:${v}`);
    for (const t of new Set(brief.report_mismatches.map((m) => m.type))) flags.push(t);
    if (!brief.report_valid) flags.push("invalid_report");
    if (brief.drift?.overlapping_files.length) flags.push("drift_overlap");
    if (brief.checks_last && !brief.checks_last.all_passed) flags.push("checks_failing");
    if (flags.length) b.flags = flags;
  }
  if (fixBudget(ctx, job).exceeded) (b.flags ??= []).push("fix_budget_exceeded");
  const bb = blockedBy(ctx, job);
  if (bb) b.blocked_by = bb;
  return b;
}

function roundSummary(r: RoundRow) {
  return {
    n: r.n, kind: r.kind, status: r.status, attempt: r.attempt, session_id: r.session_id,
    started_at: r.started_at, ended_at: r.ended_at, duration_min: r.started_at ? round2(minutesBetween(r.started_at, r.ended_at)) : null,
    exit_code: r.exit_code, signal: r.signal, error_class: r.error_class, error_message: r.error_message ? truncate(redact(r.error_message), 400) : null,
    report_valid: r.report_valid === null ? null : !!r.report_valid, checkpoint: r.checkpoint_commit?.slice(0, 12) ?? null,
    files_changed: r.files_changed, lines: r.lines_added !== null ? `+${r.lines_added} −${r.lines_deleted}` : null,
    tokens: r.tokens_in !== null ? { in: r.tokens_in, cached: r.tokens_cached, out: r.tokens_out, reasoning: r.tokens_reasoning } : null,
    cost_usd: r.cost_usd,
  };
}

export interface GetJobInput {
  job_id: string;
  round?: number;
  include?: string[];
}

export async function getJobView(ctx: Ctx, input: GetJobInput) {
  const { db, loaded } = ctx;
  const job = requireJob(db, input.job_id);
  const rounds = getRounds(db, job.id);
  const include = new Set(input.include ?? ["report", "qa_brief"]);
  const target = input.round !== undefined ? rounds.find((r) => r.n === input.round) : latestWorkerRound(db, job.id);
  if (input.round !== undefined && !target) {
    throw new OrchError("invalid_input", `Job ${job.id} has no round ${input.round}.`, "Wrong round number.", `Rounds: ${rounds.map((r) => r.n).join(", ")}.`);
  }
  const jdir = jobDir(loaded.home, job.id);
  const rdir = target ? roundDir(loaded.home, job.id, target.n) : null;
  const revisions = rounds.filter((r) => r.kind === "revision").length;
  const usage = rounds.reduce(
    (u, r) => ({
      tokens_in: u.tokens_in + (r.tokens_in ?? 0), tokens_cached: u.tokens_cached + (r.tokens_cached ?? 0), tokens_out: u.tokens_out + (r.tokens_out ?? 0),
      tokens_reasoning: u.tokens_reasoning + (r.tokens_reasoning ?? 0), cost_usd: u.cost_usd + (r.cost_usd ?? 0),
      worker_minutes: u.worker_minutes + (r.kind !== "qa_fix" && r.started_at ? minutesBetween(r.started_at, r.ended_at) : 0),
    }),
    { tokens_in: 0, tokens_cached: 0, tokens_out: 0, tokens_reasoning: 0, cost_usd: 0, worker_minutes: 0 },
  );
  usage.cost_usd = Math.round(usage.cost_usd * 10000) / 10000;
  usage.worker_minutes = round2(usage.worker_minutes);
  const out: Record<string, unknown> = {
    job: {
      id: job.id, title: job.title, status: job.status, worker: job.worker, model: job.model, effort: job.effort, mode: job.mode,
      category: job.category, tier: job.tier, privacy: job.privacy, repo_root: job.repo_root, base_ref: job.base_ref, base_commit: job.base_commit,
      branch: job.branch, worktree: job.worktree, worktree_exists: exists(job.worktree), created_at: job.created_at, updated_at: job.updated_at,
      finalized_at: job.finalized_at, final_action: job.final_action, routing_rationale: job.routing_rationale, parent_job_id: job.parent_job_id,
      network: !!job.network, timeout_min: job.timeout_min,
    },
    rounds: rounds.map(roundSummary),
    revisions: { used: revisions, max: loaded.config.qa.max_revision_rounds },
    usage: { ...usage, billing: job.worker === "codex" || job.pool === null ? "plan" : "credits" },
    fix_budget: fixBudget(ctx, job),
  };
  const bb = blockedBy(ctx, job);
  if (bb) out.blocked_by = bb;
  if (target) {
    out.round = target.n;
    if (target.error_class) {
      const help = ERROR_HELP[target.error_class];
      out.error = {
        class: target.error_class, what_happened: target.error_message ? truncate(redact(target.error_message), 600) : target.error_class,
        likely_cause: help?.likely_cause, next_step: help?.next_step,
        suggested_workers: ["rate_limited", "budget_exhausted", "auth", "model_unavailable", "worker_crash", "stalled", "timeout"].includes(target.error_class)
          ? suggestWorkers(db, loaded.config, job.worker, { privacy: job.privacy }) : undefined,
      };
    }
    const brief = roundBrief(target);
    if (include.has("report")) {
      if (target.report_json) {
        const text = truncate(target.report_json, 12_000);
        out.report = target.report_valid ? untrusted(text) : { invalid: true, ...untrusted(text) };
      } else out.report = null;
      if (!target.report_valid && brief?.report_errors) out.report_errors = brief.report_errors;
    }
    if (include.has("qa_brief")) out.qa_brief = brief;
    if (include.has("events_tail")) {
      const ev = db.all<{ seq: number; ts: string; kind: string; summary: string }>(
        "SELECT seq, ts, kind, summary FROM events WHERE job_id = ? AND n = ? AND kind != 'reasoning' ORDER BY seq DESC LIMIT 30",
        [job.id, target.n],
      );
      out.events_tail = untrusted(truncateHead(ev.reverse().map((e) => `${e.ts.slice(11, 19)} ${e.summary}`).join("\n"), 6000));
    }
    if (include.has("stderr_tail") && rdir) out.stderr_tail = untrusted(truncateHead(redact(tailFile(path.join(rdir, "stderr.log"), 40)), 4000));
    if (include.has("timeline")) {
      const counts = db.all<{ n: number; kind: string; c: number }>("SELECT n, kind, COUNT(*) AS c FROM events WHERE job_id = ? GROUP BY n, kind", [job.id]);
      out.timeline = rounds.map((r) => ({
        n: r.n, kind: r.kind, queued_at: r.queued_at, started_at: r.started_at, ended_at: r.ended_at, status: r.status,
        events: Object.fromEntries(counts.filter((c) => c.n === r.n).map((c) => [c.kind, c.c])),
      }));
    }
    if (include.has("prompt") && rdir) {
      const p = readText(path.join(rdir, "prompt.md")) ?? "";
      out.prompt = { text: truncate(p, 12_000), path: path.join(rdir, "prompt.md"), chars: p.length };
    }
  }
  out.artifacts = {
    job_dir: jdir,
    work_order: path.join(jdir, "work-order.md"),
    expectations: path.join(jdir, "expectations.json"),
    ...(rdir
      ? {
          round_dir: rdir, prompt: path.join(rdir, "prompt.md"), events: path.join(rdir, "events.jsonl"), stderr: path.join(rdir, "stderr.log"),
          final: path.join(rdir, "final.json"), exit: path.join(rdir, "exit.json"), diff: path.join(rdir, "diff.patch"), qa_brief: path.join(rdir, "qa-brief.json"),
        }
      : {}),
    checks_dir: path.join(jdir, "checks"),
    final_patch: exists(path.join(jdir, "final.patch")) ? path.join(jdir, "final.patch") : null,
  };
  return out;
}

export interface ListJobsInput {
  status?: string;
  repo_path?: string;
  worker?: string;
  since?: string;
  limit?: number;
}

export function listJobs(ctx: Ctx, input: ListJobsInput) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (input.status) {
    const statuses = input.status.split(",").map((s) => s.trim()).filter(Boolean);
    where.push(`status IN (${statuses.map(() => "?").join(",")})`);
    params.push(...statuses);
  }
  if (input.repo_path) {
    where.push("(repo_root = ? OR ? LIKE repo_root || '/%')");
    params.push(input.repo_path, input.repo_path);
  }
  if (input.worker) {
    where.push("worker = ?");
    params.push(input.worker);
  }
  if (input.since) {
    where.push("created_at >= ?");
    params.push(input.since);
  }
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 200);
  const rows = ctx.db.all<JobRow>(
    `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ${limit}`,
    params,
  );
  return { jobs: rows.map((j) => jobBrief(ctx, j)), count: rows.length };
}

export interface WaitInput {
  job_ids: string[];
  mode?: "any" | "all";
  timeout_s?: number;
}

/**
 * Block until any/all jobs finish their current round or the timeout passes
 * (FR-MCP-5). `onProgress` fires at least every 10 s.
 */
export async function waitJobs(
  ctx: Ctx,
  input: WaitInput,
  hooks: { onProgress?: (elapsedS: number, message: string) => Promise<void> | void; signal?: AbortSignal } = {},
) {
  const mode = input.mode ?? "all";
  const maxS = ctx.loaded.config.limits.wait_max_s;
  const timeoutS = Math.min(input.timeout_s ?? ctx.loaded.config.limits.wait_default_s, maxS);
  for (const id of input.job_ids) requireJob(ctx.db, id);
  const start = Date.now();
  const deadline = start + timeoutS * 1000;
  let lastProgress = start;
  let lastTick = 0;
  for (;;) {
    const briefs = input.job_ids.map((id) => jobBrief(ctx, getJob(ctx.db, id)!));
    const done = briefs.filter((b) => WAIT_DONE_STATUSES.includes(b.status as JobRow["status"]));
    const pending = briefs.filter((b) => !WAIT_DONE_STATUSES.includes(b.status as JobRow["status"]));
    if ((mode === "any" && done.length > 0) || (mode === "all" && pending.length === 0)) {
      return { done, pending, timed_out: false, waited_s: Math.round((Date.now() - start) / 1000) };
    }
    if (Date.now() >= deadline || hooks.signal?.aborted) {
      return { done, pending, timed_out: true, waited_s: Math.round((Date.now() - start) / 1000) };
    }
    if (Date.now() - lastProgress >= 10_000) {
      lastProgress = Date.now();
      const msg = pending.map((p) => `${p.job_id} ${p.status}${p.blocked_by ? ` (${p.blocked_by})` : ""}`).join(", ");
      try {
        await hooks.onProgress?.(Math.round((Date.now() - start) / 1000), `waiting: ${msg}`);
      } catch {
        /* progress is best effort */
      }
    }
    if (Date.now() - lastTick >= 2000) {
      lastTick = Date.now();
      try {
        tick(ctx);
      } catch {
        /* another process will tick */
      }
    }
    // Polling SQLite is cheap; a short interval hands finished rounds back to Claude sooner.
    await sleep(250, hooks.signal);
  }
}

// ---------------------------------------------------------------------------
// get_diff (paged, FR-MCP-3)
// ---------------------------------------------------------------------------

export interface GetDiffInput {
  job_id: string;
  range?: string;
  paths?: string[];
  stat_only?: boolean;
  cursor?: string;
  max_chars?: number;
}

function pageBoundary(text: string, start: number, max: number): number {
  const hardEnd = Math.min(text.length, start + max);
  if (hardEnd >= text.length) return text.length;
  const fileBreak = text.lastIndexOf("\ndiff --git ", hardEnd);
  if (fileBreak > start + max * 0.3) return fileBreak + 1;
  const nl = text.lastIndexOf("\n", hardEnd);
  if (nl > start) return nl + 1;
  return hardEnd;
}

export async function getDiffPage(ctx: Ctx, input: GetDiffInput) {
  const { db, loaded } = ctx;
  const job = requireJob(db, input.job_id);
  const range = input.range ?? "cumulative";
  const maxChars = Math.min(Math.max(input.max_chars ?? 30_000, 2000), 36_000);
  const cwd = exists(job.worktree) ? job.worktree : job.repo_root;
  const segments: { from: string; to: string }[] = [];
  if (range === "cumulative") {
    segments.push({ from: job.base_commit, to: headCheckpoint(db, job) });
  } else if (range === "qa") {
    for (const r of getRounds(db, job.id).filter((x) => x.kind === "qa_fix" && x.checkpoint_commit)) {
      segments.push({ from: previousCheckpoint(db, job, r.n), to: r.checkpoint_commit! });
    }
  } else {
    const m = /^round:(\d+)$/.exec(range);
    if (!m) throw new OrchError("invalid_input", `Unknown range "${range}".`, 'range must be "cumulative", "round:<n>" or "qa".', 'Use e.g. range: "round:2".');
    const r = getRound(db, job.id, Number(m[1]));
    if (!r) throw new OrchError("invalid_input", `Job ${job.id} has no round ${m[1]}.`, "Wrong round.", "Use get_job to list rounds.");
    if (!r.checkpoint_commit) return { range, note: `round ${r.n} has no checkpoint (status ${r.status})`, stat: { files: [], totals: totals([]) }, diff: untrusted(""), next_cursor: null };
    segments.push({ from: previousCheckpoint(db, job, r.n), to: r.checkpoint_commit });
  }
  const paths = input.paths ?? [];
  const allStats = [];
  for (const s of segments) if (s.from !== s.to) allStats.push(...(await diffStat(cwd, s.from, s.to, paths)));
  const t = totals(allStats);
  const statFiles = allStats.slice(0, 200).map((s) => ({ path: s.path, change: s.change, added: s.added, deleted: s.deleted, ...(s.binary ? { binary: true } : {}) }));
  const stat = { files: statFiles, totals: t, ...(allStats.length > 200 ? { files_omitted: allStats.length - 200 } : {}) };
  const key = crypto.createHash("sha1").update(JSON.stringify({ range, segments, paths })).digest("hex").slice(0, 12);
  const diffDir = path.join(jobDir(loaded.home, job.id), "diffs");
  ensureDir(diffDir);
  const patchPath = path.join(diffDir, `${range.replace(/[^a-z0-9]+/gi, "_")}-${key}.patch`);
  if (!exists(patchPath)) {
    const parts: string[] = [];
    for (const s of segments) if (s.from !== s.to) parts.push(await diffPatch(cwd, s.from, s.to, { paths }));
    fs.writeFileSync(patchPath, parts.join(""));
  }
  const uncommitted = !["queued", "preparing", "running", "collecting"].includes(job.status) && (await pendingPaths(job)).length > 0;
  const base = {
    range, from: segments[0]?.from.slice(0, 12) ?? null, to: segments[segments.length - 1]?.to.slice(0, 12) ?? null, stat, patch_path: patchPath,
    ...(uncommitted ? { uncommitted_changes: "the worktree has uncommitted edits (not shown); run_checks/record_qa/revise_job/finalize_job commit them as a qa_fix round" } : {}),
  };
  if (input.stat_only) return base;
  const text = fs.readFileSync(patchPath, "utf8");
  let offset = 0;
  if (input.cursor) {
    const m = /^o:(\d+)$/.exec(input.cursor);
    if (!m) throw new OrchError("invalid_input", `Invalid cursor "${input.cursor}".`, "Cursors come from next_cursor.", "Pass next_cursor exactly as returned.");
    offset = Number(m[1]);
  }
  const end = pageBoundary(text, offset, maxChars);
  return {
    ...base,
    offset,
    total_chars: text.length,
    diff: untrusted(redact(text.slice(offset, end))),
    next_cursor: end < text.length ? `o:${end}` : null,
  };
}

export function checksLogDir(ctx: Ctx, job: JobRow, n: number): string {
  return checksDir(ctx.loaded.home, job.id, n);
}
