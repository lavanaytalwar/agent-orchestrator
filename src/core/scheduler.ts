import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Ctx } from "./context.js";
import type { JobRow, RoundRow, RoundOptions } from "./types.js";
import { activeCooldown } from "./routing.js";
import { processMatches, processStartTime, killGroup } from "../util/proc.js";
import { runnerScript, roundDir } from "../util/paths.js";
import { exists } from "../util/fsx.js";
import { log } from "../util/log.js";

export type Spawner = (home: string, jobId: string, n: number, flags: string[]) => { pid: number; started: string | null };

/** Spawn a detached runner (its own session/process group) that survives the MCP server (FR-EXE-3). */
export const spawnRunner: Spawner = (home, jobId, n, flags) => {
  const logFile = path.join(home, "logs", `runner-${jobId}-${n}.log`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, "a");
  try {
    const child = spawn(process.execPath, [runnerScript(), jobId, String(n), ...flags], {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, ORCH_HOME: home },
    });
    child.unref();
    if (!child.pid) throw new Error("spawn returned no pid");
    return { pid: child.pid, started: processStartTime(child.pid) };
  } finally {
    fs.closeSync(fd);
  }
};

export interface TickReport {
  started: { job_id: string; n: number }[];
  collected: { job_id: string; n: number; crash: boolean }[];
  orphaned: { job_id: string; n: number }[];
  requeued: { job_id: string; n: number }[];
}

const CLAIM_GRACE_MS = 60_000;

/**
 * One scheduler tick (§12.2, §12.7), safe to run from many processes at once:
 * orphan detection and admission happen inside BEGIN IMMEDIATE; runners are spawned
 * after commit. Called every 2 s by each MCP server and by each runner at exit.
 */
export function tick(ctx: Ctx, spawner: Spawner = spawnRunner): TickReport {
  const { db, loaded } = ctx;
  const { config, home } = loaded;
  const report: TickReport = { started: [], collected: [], orphaned: [], requeued: [] };
  const actions: { jobId: string; n: number; flags: string[] }[] = [];
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  db.tx(() => {
    // 1. Orphaned rounds: runner gone (PID dead, or reused per start time).
    const active = db.all<RoundRow>("SELECT * FROM rounds WHERE status IN ('preparing','running','collecting')");
    for (const r of active) {
      if (!r.runner_pid) {
        if (r.claimed_at && now - Date.parse(r.claimed_at) > CLAIM_GRACE_MS) {
          if (r.status === "collecting") {
            db.run("UPDATE rounds SET status = 'failed', error_class = 'worker_crash', error_message = 'collector never started', ended_at = ? WHERE job_id = ? AND n = ?", [nowIso, r.job_id, r.n]);
            db.run("UPDATE jobs SET status = 'failed', updated_at = ? WHERE id = ?", [nowIso, r.job_id]);
          } else {
            db.run("UPDATE rounds SET status = 'queued', claimed_at = NULL WHERE job_id = ? AND n = ?", [r.job_id, r.n]);
            db.run("UPDATE jobs SET status = 'queued', updated_at = ? WHERE id = ?", [nowIso, r.job_id]);
            report.requeued.push({ job_id: r.job_id, n: r.n });
          }
        }
        continue;
      }
      if (processMatches(r.runner_pid, r.runner_started)) continue;
      report.orphaned.push({ job_id: r.job_id, n: r.n });
      const opts = JSON.parse(r.options_json || "{}") as RoundOptions;
      const exitFile = path.join(roundDir(home, r.job_id, r.n), "exit.json");
      const hasExit = exists(exitFile);
      if (r.worker_pgid && !hasExit) killGroup(r.worker_pgid, "SIGKILL"); // never leave an orphaned worker behind
      if ((opts.collect_attempts ?? 0) >= 1) {
        db.run(
          "UPDATE rounds SET status = 'failed', error_class = 'worker_crash', error_message = COALESCE(error_message, 'runner died during collection'), ended_at = COALESCE(ended_at, ?), runner_pid = NULL WHERE job_id = ? AND n = ?",
          [nowIso, r.job_id, r.n],
        );
        db.run("UPDATE jobs SET status = 'failed', updated_at = ? WHERE id = ?", [nowIso, r.job_id]);
        continue;
      }
      opts.collect_attempts = (opts.collect_attempts ?? 0) + 1;
      if (!hasExit) opts.crash_reason = "runner process disappeared without an exit record";
      db.run(
        "UPDATE rounds SET status = 'collecting', runner_pid = NULL, runner_started = NULL, claimed_at = ?, options_json = ? WHERE job_id = ? AND n = ?",
        [nowIso, JSON.stringify(opts), r.job_id, r.n],
      );
      db.run("UPDATE jobs SET status = 'collecting', updated_at = ? WHERE id = ?", [nowIso, r.job_id]);
      actions.push({ jobId: r.job_id, n: r.n, flags: hasExit ? ["--collect"] : ["--collect", "--crash"] });
      report.collected.push({ job_id: r.job_id, n: r.n, crash: !hasExit });
    }

    // 2. Admission (FIFO within priority; per-worker, per-pool and per-repo limits).
    const running = db.all<{ worker: string; pool: string | null; repo_root: string }>(
      "SELECT worker, pool, repo_root FROM jobs WHERE status IN ('preparing','running','collecting')",
    );
    const byWorker = new Map<string, number>();
    const byPool = new Map<string, number>();
    const byRepo = new Map<string, number>();
    const inc = (m: Map<string, number>, k: string | null) => k && m.set(k, (m.get(k) ?? 0) + 1);
    for (const j of running) {
      inc(byWorker, j.worker);
      inc(byPool, j.pool);
      inc(byRepo, j.repo_root);
    }
    const queued = db.all<JobRow>("SELECT * FROM jobs WHERE status = 'queued' ORDER BY priority DESC, created_at ASC");
    for (const j of queued) {
      const w = config.workers[j.worker];
      if (!w) {
        db.run("UPDATE jobs SET status = 'failed', updated_at = ? WHERE id = ?", [nowIso, j.id]);
        db.run(
          "UPDATE rounds SET status = 'failed', error_class = 'model_unavailable', error_message = ? WHERE job_id = ? AND status = 'queued'",
          [`worker profile "${j.worker}" is no longer configured`, j.id],
        );
        continue;
      }
      const profile = { ...w, id: j.worker };
      if (activeCooldown(db, profile, now)) continue;
      if ((byWorker.get(j.worker) ?? 0) >= w.max_concurrent) continue;
      if (j.pool) {
        const max = config.pools[j.pool]?.max_concurrent_requests ?? Infinity;
        if ((byPool.get(j.pool) ?? 0) >= max) continue;
      }
      if ((byRepo.get(j.repo_root) ?? 0) >= config.limits.per_repo) continue;
      const round = db.get<{ n: number }>("SELECT n FROM rounds WHERE job_id = ? AND status = 'queued' ORDER BY n DESC LIMIT 1", [j.id]);
      if (!round) {
        db.run("UPDATE jobs SET status = 'failed', updated_at = ? WHERE id = ?", [nowIso, j.id]);
        continue;
      }
      db.run("UPDATE rounds SET status = 'preparing', claimed_at = ?, runner_pid = NULL, runner_started = NULL WHERE job_id = ? AND n = ?", [nowIso, j.id, round.n]);
      db.run("UPDATE jobs SET status = 'preparing', updated_at = ? WHERE id = ?", [nowIso, j.id]);
      inc(byWorker, j.worker);
      inc(byPool, j.pool);
      inc(byRepo, j.repo_root);
      actions.push({ jobId: j.id, n: round.n, flags: [] });
      report.started.push({ job_id: j.id, n: round.n });
    }
  });

  // 3. Spawn outside the transaction.
  for (const a of actions) {
    try {
      const { pid, started } = spawner(home, a.jobId, a.n, a.flags);
      db.run("UPDATE rounds SET runner_pid = ?, runner_started = ? WHERE job_id = ? AND n = ? AND runner_pid IS NULL AND status IN ('preparing','collecting')", [
        pid, started, a.jobId, a.n,
      ]);
    } catch (err) {
      log().error({ err, job: a.jobId }, "failed to spawn runner");
      const t = new Date().toISOString();
      db.run("UPDATE rounds SET status = 'failed', error_class = 'worker_crash', error_message = ?, ended_at = ? WHERE job_id = ? AND n = ?", [
        `could not spawn runner: ${(err as Error).message}`, t, a.jobId, a.n,
      ]);
      db.run("UPDATE jobs SET status = 'failed', updated_at = ? WHERE id = ?", [t, a.jobId]);
    }
  }
  return report;
}

/** Why a queued job is not running yet (for JobBrief.blocked_by). */
export function blockedBy(ctx: Ctx, job: JobRow): string | undefined {
  if (job.status !== "queued") return undefined;
  const w = ctx.loaded.config.workers[job.worker];
  if (!w) return "worker_not_configured";
  const cd = activeCooldown(ctx.db, { ...w, id: job.worker });
  if (cd) return `cooldown(${cd.until})`;
  const cnt = (sql: string, p: string) => ctx.db.get<{ c: number }>(sql, [p])?.c ?? 0;
  if (cnt("SELECT COUNT(*) AS c FROM jobs WHERE worker = ? AND status IN ('preparing','running','collecting')", job.worker) >= w.max_concurrent) return `limit(worker ${job.worker})`;
  if (job.pool) {
    const max = ctx.loaded.config.pools[job.pool]?.max_concurrent_requests ?? Infinity;
    if (cnt("SELECT COUNT(*) AS c FROM jobs WHERE pool = ? AND status IN ('preparing','running','collecting')", job.pool) >= max) return `limit(pool ${job.pool})`;
  }
  if (cnt("SELECT COUNT(*) AS c FROM jobs WHERE repo_root = ? AND status IN ('preparing','running','collecting')", job.repo_root) >= ctx.loaded.config.limits.per_repo) return "limit(repo)";
  return "scheduling";
}
