import fs from "node:fs";
import path from "node:path";
import { getCtx, type Ctx } from "../core/context.js";
import { loadProjectConfig, workerProfile } from "../core/config.js";
import { getJob, getRound, jobOptions, roundOptions } from "../core/store.js";
import { workerBaseEnv } from "../core/health.js";
import { tick } from "../core/scheduler.js";
import type { JobRow, RoundRow } from "../core/types.js";
import { adapterFor, resolveBinary } from "../workers/registry.js";
import type { RoundContext } from "../workers/adapter.js";
import { opencodePaths } from "../workers/opencode/adapter.js";
import { prepare, findInstructionFiles } from "./prepare.js";
import { supervise, replayEvents, type ExecResult } from "./supervise.js";
import { collect } from "./collect.js";
import { ensureDir, readJson, tailFile, writeJson } from "../util/fsx.js";
import { jobDir, roundDir } from "../util/paths.js";
import { keepAwake, processStartTime } from "../util/proc.js";
import { nowIso } from "../util/text.js";
import { initLogger, log } from "../util/log.js";

export interface RunnerFlags {
  collect?: boolean;
  crash?: boolean;
}

function finishWithoutWorker(ctx: Ctx, job: JobRow, n: number, status: "failed" | "cancelled", errorClass: string, message: string): void {
  const now = nowIso();
  ctx.db.tx(() => {
    ctx.db.run(
      "UPDATE rounds SET status = ?, error_class = ?, error_message = ?, started_at = COALESCE(started_at, ?), ended_at = ?, runner_pid = NULL WHERE job_id = ? AND n = ?",
      [status, errorClass, message, now, now, job.id, n],
    );
    ctx.db.run("UPDATE jobs SET status = ?, cancel_requested = 0, updated_at = ? WHERE id = ?", [status, now, job.id]);
  });
  writeJson(path.join(roundDir(ctx.loaded.home, job.id, n), "status.json"), { job_id: job.id, round: n, status, error_class: errorClass, error_message: message, at: now });
}

export async function buildRoundContext(ctx: Ctx, job: JobRow, round: RoundRow, bin: string): Promise<RoundContext> {
  const profile = workerProfile(ctx.loaded.config, job.worker)!;
  const opts = jobOptions(job);
  const ro = roundOptions(round) as { effort?: string };
  const { project } = loadProjectConfig(job.repo_root);
  const rdir = roundDir(ctx.loaded.home, job.id, round.n);
  const promptFile = path.join(rdir, "prompt.md");
  const baseEnv = workerBaseEnv(project.env_passthrough).env;
  const rc: RoundContext = {
    jobId: job.id, round: round.n, mode: job.mode, profile, bin, worktree: job.worktree, jobDir: jobDir(ctx.loaded.home, job.id), roundDir: rdir,
    promptFile, promptText: fs.readFileSync(promptFile, "utf8"), sessionId: round.kind === "revision" ? round.session_id : null,
    images: round.kind === "initial" ? opts.images ?? [] : [], network: !!job.network, model: job.model,
    effort: ro.effort ?? (profile.harness === "codex" ? job.effort : null), variant: ro.effort ?? opts.variant ?? (profile.harness === "opencode" ? job.effort : null),
    baseEnv, finalFile: path.join(rdir, "final.json"),
  };
  if (profile.harness === "opencode") {
    rc.instructions = await findInstructionFiles(job.worktree);
    rc.opencodePaths = await opencodePaths(bin, baseEnv);
  }
  return rc;
}

async function executeRound(ctx: Ctx, jobId: string, n: number): Promise<void> {
  const { db, loaded } = ctx;
  const { config, home } = loaded;
  let job = getJob(db, jobId)!;
  const round = getRound(db, jobId, n)!;
  const rdir = roundDir(home, jobId, n);
  ensureDir(rdir);
  const profile = workerProfile(config, job.worker);
  if (!profile) return finishWithoutWorker(ctx, job, n, "failed", "model_unavailable", `worker profile "${job.worker}" is not configured`);
  if (job.cancel_requested) return finishWithoutWorker(ctx, job, n, "cancelled", "cancelled", round.error_message ?? "cancelled before start");

  const prep = await prepare(ctx, job, round);
  if (!prep.ok) return finishWithoutWorker(ctx, job, n, "failed", "setup_failed", prep.error ?? "setup failed");
  job = getJob(db, jobId)!;
  if (job.cancel_requested) return finishWithoutWorker(ctx, job, n, "cancelled", "cancelled", round.error_message ?? "cancelled during setup");

  const bin = resolveBinary(profile);
  if (!bin.path) {
    return finishWithoutWorker(ctx, job, n, "failed", "worker_crash", `${profile.harness} binary not found (tried: ${bin.tried.join(", ")}); set workers.${profile.id}.binary`);
  }
  const adapter = adapterFor(profile.harness);
  const rc = await buildRoundContext(ctx, job, round, bin.path);
  const inv = adapter.buildInvocation(rc);
  writeJson(path.join(rdir, "invocation.json"), {
    bin: inv.bin, cwd: inv.cwd, stdin: inv.stdinFile ?? null,
    argv: inv.argv.map((a) => (a === rc.promptText ? "<prompt.md>" : a.length > 400 ? `${a.slice(0, 80)}…(${a.length} chars)` : a)),
    env_keys: Object.keys(inv.env).sort(), binary_source: bin.source, warning: bin.warning ?? null,
  });
  const now = nowIso();
  db.tx(() => {
    db.run("UPDATE rounds SET status = 'running', started_at = ?, last_event_at = ? WHERE job_id = ? AND n = ?", [now, now, jobId, n]);
    db.run("UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ?", [now, jobId]);
  });
  const seqStart = (db.get<{ m: number | null }>("SELECT MAX(seq) AS m FROM events WHERE job_id = ? AND n = ?", [jobId, n])?.m ?? 0) + 1;
  const timeoutMin = (roundOptions(round) as { timeout_min?: number }).timeout_min ?? job.timeout_min;
  // Keep the Mac awake while the worker runs and through collection (which may run a repair turn).
  const awake = config.keep_awake ? keepAwake() : null;
  try {
    const exec: ExecResult = await supervise({
      db, jobId, n, adapter, inv,
      eventsFile: path.join(rdir, "events.jsonl"),
      stderrFile: path.join(rdir, "stderr.log"),
      timeoutMs: timeoutMin * 60_000,
      stallMs: (jobOptions(job).stall_min ?? config.limits.stall_min) * 60_000,
      killGraceMs: config.limits.kill_grace_s * 1000,
      seqStart,
      onSpawn: (pgid) => db.run("UPDATE rounds SET worker_pgid = ? WHERE job_id = ? AND n = ?", [pgid, jobId, n]),
    });
    writeJson(path.join(rdir, "exit.json"), {
      code: exec.exit.code, signal: exec.exit.signal, reason: exec.reason, started_at: exec.startedAt, ended_at: exec.endedAt, spawn_error: exec.spawnError ?? null,
    });
    const t = nowIso();
    db.tx(() => {
      db.run("UPDATE rounds SET status = 'collecting', exit_code = ?, signal = ?, ended_at = ? WHERE job_id = ? AND n = ?", [exec.exit.code, exec.exit.signal, t, jobId, n]);
      db.run("UPDATE jobs SET status = 'collecting', updated_at = ? WHERE id = ?", [t, jobId]);
    });
    await collect(ctx, jobId, n, { exec, roundCtx: rc });
  } finally {
    awake?.stop();
  }
}

/** Finish collection for a round whose runner died (§12.7). */
async function collectRecovered(ctx: Ctx, job: JobRow, round: RoundRow, crash: boolean): Promise<void> {
  const profile = workerProfile(ctx.loaded.config, job.worker);
  if (!profile) return finishWithoutWorker(ctx, job, round.n, "failed", "worker_crash", "worker profile missing during recovery");
  const adapter = adapterFor(profile.harness);
  const rdir = roundDir(ctx.loaded.home, job.id, round.n);
  const state = replayEvents(adapter, path.join(rdir, "events.jsonl"));
  const exitRec = readJson<{ code: number | null; signal: string | null; reason?: string; ended_at?: string }>(path.join(rdir, "exit.json"));
  const exec: ExecResult = {
    exit: { code: exitRec?.code ?? null, signal: exitRec?.signal ?? null },
    reason: (exitRec?.reason as ExecResult["reason"]) ?? "exited",
    state,
    stderrTail: tailFile(path.join(rdir, "stderr.log"), 200),
    startedAt: round.started_at ?? nowIso(),
    endedAt: exitRec?.ended_at ?? nowIso(),
  };
  const ro = roundOptions(round);
  await collect(ctx, job.id, round.n, { exec, crash: crash ? ro.crash_reason ?? "runner process disappeared" : undefined, roundCtx: null });
}

/**
 * Detached runner entry: one process per round (FR-EXE-3). Claims the round,
 * runs prepare → execute → collect, and ticks the scheduler on exit so the queue
 * keeps moving with no MCP server alive.
 */
export async function runRound(jobId: string, n: number, flags: RunnerFlags = {}): Promise<number> {
  const ctx = getCtx();
  initLogger(ctx.loaded.home, `runner-${jobId}-${n}`);
  const { db } = ctx;
  const job = getJob(db, jobId);
  const round = getRound(db, jobId, n);
  if (!job || !round) {
    log().error({ jobId, n }, "unknown job/round");
    return 2;
  }
  const started = processStartTime(process.pid);
  const expected = flags.collect ? "collecting" : "preparing";
  const claim = db.run(
    `UPDATE rounds SET runner_pid = ?, runner_started = ? WHERE job_id = ? AND n = ? AND status = ? AND (runner_pid IS NULL OR runner_pid = ?)`,
    [process.pid, started, jobId, n, expected, process.pid],
  );
  if (claim.changes === 0) {
    log().warn({ jobId, n, status: round.status }, "round not claimable by this runner; exiting");
    return 0;
  }
  try {
    if (flags.collect) await collectRecovered(ctx, job, round, !!flags.crash);
    else await executeRound(ctx, jobId, n);
  } catch (err) {
    log().error({ err }, "runner failed");
    try {
      const j = getJob(db, jobId)!;
      const r = getRound(db, jobId, n)!;
      if (["preparing", "running", "collecting"].includes(r.status)) {
        finishWithoutWorker(ctx, j, n, "failed", "worker_crash", `runner error: ${(err as Error).message}`);
      }
    } catch {
      /* best effort */
    }
  } finally {
    try {
      tick(ctx);
    } catch (err) {
      log().warn({ err }, "exit tick failed");
    }
  }
  return 0;
}
