import fs from "node:fs";
import path from "node:path";
import type { Ctx } from "../core/context.js";
import type { ErrorClass, RoundOptions } from "../core/types.js";
import { loadProjectConfig, workerProfile, type WorkerProfile } from "../core/config.js";
import { getJob, getRound, jobExpectations, jobOptions, jobScope, previousCheckpoint, roundOptions } from "../core/store.js";
import { applyCooldown, resetCooldown, suggestWorkers } from "../core/routing.js";
import { adapterFor } from "../workers/registry.js";
import { newParseState, type ClassifiedError, type RoundContext, type Usage } from "../workers/adapter.js";
import { findRolloutFile, readQuota } from "../workers/codex/quota.js";
import { refreshLedger } from "../usage/codex-ledger.js";
import { checkpoint } from "../git/checkpoint.js";
import { diffPatch, diffStat, type FileStat } from "../git/diff.js";
import { computeBrief, type QaBrief } from "../qa/brief.js";
import { repairMessage, type ReportResult } from "../workorder/report.js";
import { roundCost } from "../usage/pricing.js";
import { redactDeep } from "../security/redact.js";
import { supervise, type ExecResult } from "./supervise.js";
import { ensureDir, exists, writeJson } from "../util/fsx.js";
import { roundDir } from "../util/paths.js";
import { nowIso } from "../util/text.js";
import { run } from "../util/proc.js";
import { log } from "../util/log.js";

const REASON_TEXT: Record<string, string> = {
  timeout: "the round hit its hard timeout and the worker was terminated",
  stalled: "the worker produced no events within the stall limit and was terminated",
  cancelled: "the job was cancelled",
};

function addUsage(a: Usage, b: Usage): void {
  a.input += b.input;
  a.cached += b.cached;
  a.output += b.output;
  a.reasoning += b.reasoning;
  if (b.costReported) {
    a.costUsd += b.costUsd;
    a.costReported = true;
  }
}

/** Record Codex plan quota windows from the round's rollout file (FR-USE-6). Never fails the job. */
export function recordCodexQuota(ctx: Ctx, profile: WorkerProfile, threadId: string): void {
  try {
    const file = findRolloutFile(threadId);
    if (!file) return;
    const q = readQuota(file);
    if (!q) return;
    const now = nowIso();
    for (const w of [q.primary, q.secondary]) {
      if (!w) continue;
      ctx.db.run("INSERT INTO quota_readings (worker, ts, window_minutes, used_percent, resets_at, plan_type) VALUES (?, ?, ?, ?, ?, ?)", [
        profile.id, now, w.window_minutes, w.used_percent, w.resets_at ? new Date(w.resets_at * 1000).toISOString() : null, q.plan_type,
      ]);
    }
    ctx.db.run(
      "INSERT INTO worker_state (worker, quota_json, quota_at) VALUES (?, ?, ?) ON CONFLICT(worker) DO UPDATE SET quota_json = excluded.quota_json, quota_at = excluded.quota_at",
      [profile.id, JSON.stringify(q), now],
    );
    if (q.rate_limit_reached_type) {
      const resets = [q.primary, q.secondary].filter((w) => w && w.resets_at && w.used_percent >= 100).map((w) => w!.resets_at!);
      const resetAt = resets.length ? new Date(Math.max(...resets) * 1000).toISOString() : undefined;
      applyCooldown(ctx.db, profile, { errorClass: "rate_limited", message: `Codex ${q.rate_limit_reached_type} limit reached`, resetAt, scope: "worker" });
    }
  } catch (err) {
    log().warn({ err }, "codex quota parse failed (forecast dropped)");
  }
}

async function notify(ctx: Ctx, title: string, status: string): Promise<void> {
  if (!ctx.loaded.config.notifications || process.platform !== "darwin") return;
  await run("osascript", ["-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "Orchestrator"', "-e", "end run", `${title}: ${status}`], {
    timeoutMs: 5000,
  });
}

export interface CollectOptions {
  exec: ExecResult;
  /** Set when the runner died without an exit record (orphan recovery). */
  crash?: string;
  /** Present for live runs; enables the one repair turn. */
  roundCtx?: RoundContext | null;
}

/**
 * Collect phase (§4.3): classify errors, extract the report (one repair turn if
 * needed, FR-ERR-3), checkpoint partial or complete edits, diff, compute the QA
 * brief, record usage/cost/quota, apply cooldowns and set the final status.
 */
export async function collect(ctx: Ctx, jobId: string, n: number, o: CollectOptions): Promise<void> {
  const { db, loaded } = ctx;
  const { config, home } = loaded;
  const job = getJob(db, jobId)!;
  const round = getRound(db, jobId, n)!;
  const profile = workerProfile(config, job.worker)!;
  const adapter = adapterFor(profile.harness);
  const rdir = roundDir(home, jobId, n);
  const opts = jobOptions(job);
  const { project } = loadProjectConfig(job.repo_root);
  const state = o.exec.state;

  let errorClass: ErrorClass | null = null;
  let errorMessage: string | null = null;
  let classified: ClassifiedError | null = null;
  if (o.crash) {
    errorClass = "worker_crash";
    errorMessage = o.crash;
  } else if (o.exec.spawnError) {
    errorClass = "worker_crash";
    errorMessage = `could not start the worker: ${o.exec.spawnError}`;
  } else if (o.exec.reason !== "exited") {
    errorClass = o.exec.reason;
    errorMessage = REASON_TEXT[o.exec.reason] ?? o.exec.reason;
    if (o.exec.reason === "cancelled" && round.error_message) errorMessage = round.error_message;
  } else {
    classified = adapter.classifyError(state, o.exec.exit, o.exec.stderrTail, config.error_patterns);
    if (classified) {
      errorClass = classified.errorClass;
      errorMessage = classified.message;
    }
  }

  // Report, with one automatic repair turn in the same session.
  const finalFile = path.join(rdir, "final.json");
  let rep: ReportResult = adapter.extractReport(state, finalFile);
  let repairNote: string | undefined;
  const canRepair =
    !errorClass && !rep.report && !!adapter.buildRepairInvocation && !round.repair_attempted && !!state.sessionId && !!o.roundCtx &&
    o.exec.exit.signal === null && !getJob(db, jobId)!.cancel_requested;
  if (canRepair) {
    db.run("UPDATE rounds SET repair_attempted = 1 WHERE job_id = ? AND n = ?", [jobId, n]);
    const repDir = path.join(rdir, "repair");
    ensureDir(repDir);
    const promptFile = path.join(repDir, "prompt.md");
    fs.writeFileSync(promptFile, repairMessage(rep.errors));
    const rctx: RoundContext = {
      ...o.roundCtx!, sessionId: state.sessionId, promptFile, promptText: fs.readFileSync(promptFile, "utf8"), finalFile: path.join(repDir, "final.json"), images: [],
    };
    const repState = newParseState();
    repState.sessionId = state.sessionId;
    const seqStart = (db.get<{ m: number | null }>("SELECT MAX(seq) AS m FROM events WHERE job_id = ? AND n = ?", [jobId, n])?.m ?? 0) + 1;
    const ex2 = await supervise({
      db, jobId, n, adapter, inv: adapter.buildRepairInvocation!(rctx, rep.errors), eventsFile: path.join(repDir, "events.jsonl"),
      stderrFile: path.join(repDir, "stderr.log"), timeoutMs: 10 * 60_000, stallMs: Math.min(config.limits.stall_min, 5) * 60_000,
      killGraceMs: config.limits.kill_grace_s * 1000, seqStart, state: repState,
    });
    writeJson(path.join(repDir, "exit.json"), { code: ex2.exit.code, signal: ex2.exit.signal, reason: ex2.reason, started_at: ex2.startedAt, ended_at: ex2.endedAt });
    addUsage(state.usage, repState.usage);
    const rep2 = adapter.extractReport(repState, rctx.finalFile);
    if (rep2.report) {
      rep = rep2;
      repairNote = "report repaired in one repair turn";
    } else {
      repairNote = `repair turn failed: ${rep2.errors.slice(0, 2).join("; ")}`;
      rep = { ...rep, errors: [...rep.errors, ...rep2.errors.map((e) => `after repair: ${e}`)] };
    }
  }
  if (!rep.report && !errorClass) {
    errorClass = "invalid_report";
    errorMessage = `invalid or missing final report${canRepair ? " after one repair turn" : ""}: ${rep.errors.slice(0, 3).join("; ")}`;
  }

  // Checkpoint whatever is in the worktree (partial edits included, §12.3).
  const prev = previousCheckpoint(db, job, n);
  let head = prev;
  let stats: FileStat[] = [];
  if (exists(job.worktree)) {
    try {
      const cp = await checkpoint(job.worktree, { jobId, n, actor: job.worker, exclude: opts.setup_artifacts });
      head = cp.commit;
      stats = prev === head ? [] : await diffStat(job.worktree, prev, head);
      fs.writeFileSync(path.join(rdir, "diff.patch"), prev === head ? "" : await diffPatch(job.worktree, prev, head));
    } catch (err) {
      log().error({ err }, "checkpoint failed");
      errorMessage = `${errorMessage ? errorMessage + "; " : ""}checkpoint failed: ${(err as Error).message}`;
    }
  }

  // FR-ERR-5: retry a crash once automatically when nothing was changed.
  if (errorClass === "worker_crash" && stats.length === 0 && round.attempt === 1 && !getJob(db, jobId)!.cancel_requested) {
    const archive = path.join(rdir, "attempt-1");
    ensureDir(archive);
    for (const f of ["events.jsonl", "stderr.log", "exit.json", "final.json", "diff.patch", "repair", "invocation.json"]) {
      const src = path.join(rdir, f);
      if (exists(src)) fs.renameSync(src, path.join(archive, f));
    }
    const ro: RoundOptions = { ...roundOptions(round), collect_attempts: 0 };
    delete ro.crash_reason;
    const now = nowIso();
    db.tx(() => {
      db.run(
        `UPDATE rounds SET status = 'queued', attempt = 2, runner_pid = NULL, runner_started = NULL, worker_pgid = NULL, claimed_at = NULL,
           started_at = NULL, ended_at = NULL, exit_code = NULL, signal = NULL, error_class = NULL, repair_attempted = 0,
           error_message = ?, options_json = ? WHERE job_id = ? AND n = ?`,
        [`auto-retry after worker_crash (attempt 1: ${errorMessage ?? "unknown"})`, JSON.stringify(ro), jobId, n],
      );
      db.run("UPDATE jobs SET status = 'queued', updated_at = ? WHERE id = ?", [now, jobId]);
    });
    log().info({ job: jobId, n }, "auto-retrying crashed round");
    return;
  }

  // QA brief (FR-QA-1).
  const statusText = errorClass && errorClass !== "invalid_report" ? errorClass : rep.report?.status ?? "invalid_report";
  let brief: QaBrief | null = null;
  if (exists(job.worktree)) {
    try {
      brief = await computeBrief({
        repoRoot: job.repo_root, wt: job.worktree, baseCommit: job.base_commit, prevCommit: prev, headCommit: head, round: n,
        status: statusText, report: rep.report ?? null, reportErrors: rep.errors, scope: jobScope(job), protectedPaths: project.protected_paths,
        expectations: jobExpectations(job), acceptanceIds: opts.acceptance_ids ?? [], noNewDeps: !!opts.no_new_deps,
        driftSince: job.source_head, denials: state.denials.length, mode: job.mode,
      });
      writeJson(path.join(rdir, "qa-brief.json"), brief);
    } catch (err) {
      log().error({ err }, "QA brief failed");
    }
  }

  const cost = roundCost(state.usage, profile, config, job.model);
  if (profile.harness === "codex" && state.sessionId) recordCodexQuota(ctx, profile, state.sessionId);
  if (profile.harness === "codex") {
    // Keep the subscription-wide token ledger current (orch codex-usage). Never fails the job.
    await refreshLedger(ctx.loaded.paths.home, { orchWorktrees: ctx.loaded.paths.worktrees }).catch((err) => log().warn({ err }, "codex usage ledger refresh failed"));
  }

  let cooldown: { key: string; until: string } | undefined;
  if (classified && (classified.errorClass === "rate_limited" || classified.errorClass === "budget_exhausted")) {
    cooldown = applyCooldown(db, profile, classified);
  } else if (!errorClass || errorClass === "invalid_report") {
    resetCooldown(db, profile);
  }

  const roundStatus = errorClass === "cancelled" ? "cancelled" : errorClass && errorClass !== "invalid_report" ? "failed" : "completed";
  const jobStatus = roundStatus === "cancelled" ? "cancelled" : roundStatus === "failed" ? "failed" : "needs_review";
  const ro: RoundOptions & { repair?: string; report_source?: string; cost_source?: string } = {
    ...roundOptions(round), sandbox_denials: state.denials.length,
  };
  if (cooldown) ro.cooldown_until = cooldown.until;
  if (repairNote) ro.repair = repairNote;
  if (rep.source) ro.report_source = rep.source;
  ro.cost_source = cost.source;
  const now = nowIso();
  const reportJson = rep.report ? JSON.stringify(redactDeep(rep.report)) : rep.raw !== undefined ? JSON.stringify(redactDeep(rep.raw)) : null;
  db.tx(() => {
    db.run(
      `UPDATE rounds SET status = @st, ended_at = COALESCE(ended_at, @now), exit_code = @code, signal = @sig, error_class = @ec, error_message = @em,
         report_json = @rj, report_valid = @rv, checkpoint_commit = @cp, files_changed = @fc, lines_added = @la, lines_deleted = @ld,
         tokens_in = @ti, tokens_cached = @tc, tokens_out = @to, tokens_reasoning = @tr, cost_usd = @cost, qa_brief_json = @qb,
         session_id = COALESCE(@sid, session_id), runner_pid = NULL, options_json = @opts
       WHERE job_id = @job AND n = @n`,
      {
        st: roundStatus, now, code: o.exec.exit.code, sig: o.exec.exit.signal, ec: errorClass, em: errorMessage, rj: reportJson, rv: rep.report ? 1 : 0,
        cp: exists(job.worktree) ? head : null, fc: stats.length, la: stats.reduce((s, x) => s + x.added, 0), ld: stats.reduce((s, x) => s + x.deleted, 0),
        ti: state.usage.input, tc: state.usage.cached, to: state.usage.output, tr: state.usage.reasoning, cost: cost.costUsd,
        qb: brief ? JSON.stringify(brief) : null, sid: state.sessionId ?? null, opts: JSON.stringify(ro), job: jobId, n,
      },
    );
    db.run("UPDATE jobs SET status = ?, cancel_requested = 0, updated_at = ? WHERE id = ?", [jobStatus, now, jobId]);
  });
  writeJson(path.join(rdir, "status.json"), {
    job_id: jobId, round: n, status: roundStatus, job_status: jobStatus, error_class: errorClass, error_message: errorMessage,
    report_valid: !!rep.report, checkpoint: head, files_changed: stats.length, cost_usd: cost.costUsd, at: now,
  });
  log().info({ job: jobId, n, roundStatus, errorClass }, "round collected");

  if (config.routing.auto_failover && (errorClass === "rate_limited" || errorClass === "budget_exhausted") && opts.dispatch_input) {
    try {
      const { dispatchJob, readWorkOrder } = await import("../core/jobs.js");
      const next = suggestWorkers(db, config, job.worker, { privacy: job.privacy, needsVision: (opts.images?.length ?? 0) > 0, project })[0];
      if (next) {
        const input = opts.dispatch_input as unknown as import("../core/jobs.js").DispatchInput;
        await dispatchJob(ctx, {
          ...input, worker: next, work_order: readWorkOrder(ctx, job), base_ref: job.base_commit, idempotency_key: `${job.id}:failover`,
          parent_job_id: job.id, routing_rationale: `auto-failover from ${job.worker} after ${errorClass}`.slice(0, 500),
        });
      }
    } catch (err) {
      log().warn({ err }, "auto-failover dispatch failed");
    }
  }
  await notify(ctx, job.title, jobStatus === "needs_review" ? "ready for review" : `${jobStatus}${errorClass ? ` (${errorClass})` : ""}`);
}
