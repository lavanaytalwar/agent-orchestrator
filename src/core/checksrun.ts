import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { Ctx } from "./context.js";
import type { CheckSpec } from "./types.js";
import { loadProjectConfig } from "./config.js";
import { OrchError } from "./errors.js";
import { commitPendingFixes, readWorkOrder, withJobLock } from "./jobs.js";
import { workerBaseEnv } from "./health.js";
import { jobChecks, jobOptions, latestRound, latestWorkerRound, requireJob, roundBrief, roundReport } from "./store.js";
import { BaselineSession, runCheck, type CheckResult } from "../qa/checks.js";
import { applyChecksToBrief } from "../qa/brief.js";
import { parseWorkOrder } from "../workorder/parse.js";
import { resetToHead } from "../git/checkpoint.js";
import { repoRootOf } from "../git/git.js";
import { exists, writeJson } from "../util/fsx.js";
import { checksDir, roundDir } from "../util/paths.js";
import { truncateHead, untrusted } from "../util/text.js";

export interface RunChecksInput {
  job_id?: string;
  repo_path?: string;
  names?: string[];
  extra?: (string | { name?: string; cmd: string; timeout_min?: number })[];
  baseline_on_failure?: boolean;
}

function compact(r: CheckResult) {
  const lines = r.status === "pass" ? 5 : 60;
  const tail = r.tail.split("\n").slice(-lines).join("\n");
  return {
    name: r.name, cmd: r.cmd, status: r.status, exit_code: r.exit_code, duration_s: r.duration_s, baseline: r.baseline,
    tail: untrusted(truncateHead(tail, r.status === "pass" ? 600 : 4000)), log_path: r.log_path,
  };
}

function extras(input: RunChecksInput): CheckSpec[] {
  return (input.extra ?? []).map((e, i) => (typeof e === "string" ? { name: `extra-${i + 1}`, cmd: e } : { name: e.name ?? `extra-${i + 1}`, cmd: e.cmd, timeout_min: e.timeout_min }));
}

/**
 * run_checks (FR-QA-2/3): commit pending QA fixes, run the checks in the job worktree
 * independently of the worker, classify failures against the base commit, undo any
 * files the checks themselves modified, and fold the results into the QA brief.
 */
export async function runChecksTool(ctx: Ctx, input: RunChecksInput, onProgress?: (msg: string) => Promise<void> | void) {
  const { db, loaded } = ctx;
  const { config, home } = loaded;
  if (input.job_id) {
    const jobId = input.job_id;
    return withJobLock(jobId, async () => {
      const job = requireJob(db, jobId);
      if (["queued", "preparing", "running", "collecting"].includes(job.status)) {
        throw new OrchError("invalid_state", `Job ${job.id} is ${job.status}.`, "Checks run after the worker round finished.", "wait_jobs first.");
      }
      if (!exists(job.worktree)) throw new OrchError("invalid_state", `The worktree of ${job.id} is gone (job ${job.status}).`, "Finalized or removed.", "Run checks in your checkout with repo_path instead.");
      const fix = await commitPendingFixes(ctx, job);
      const all = jobChecks(job);
      let checks = all;
      if (input.names?.length) {
        const unknown = input.names.filter((n) => !all.some((c) => c.name === n));
        if (unknown.length) throw new OrchError("invalid_input", `Unknown check name(s): ${unknown.join(", ")}.`, "Names come from the job's check list.", `Available: ${all.map((c) => c.name).join(", ") || "(none)"}.`);
        checks = all.filter((c) => input.names!.includes(c.name));
      }
      checks = [...checks, ...extras(input)];
      const n = latestRound(db, job.id)?.n ?? 1;
      if (!checks.length) {
        return { job_id: job.id, round: n, results: [], all_passed: true, note: "No checks configured: add `checks` to .orchestrator.yml or Verification commands to the work order, or pass extra.", fix_budget: fix };
      }
      const { project } = loadProjectConfig(job.repo_root);
      const env = workerBaseEnv(project.env_passthrough).env;
      const dir = checksDir(home, job.id, n);
      const results: CheckResult[] = [];
      for (const [i, c] of checks.entries()) {
        await onProgress?.(`check ${i + 1}/${checks.length}: ${c.name}`);
        const r = await runCheck(c, { cwd: job.worktree, env, logFile: path.join(dir, `${c.name}.log`), defaultTimeoutMin: config.limits.check_timeout_min });
        results.push(r);
      }
      // Checks verify; they must not change the candidate. Undo their side effects (setup outputs stay).
      const sideEffects = await resetToHead(job.worktree, jobOptions(requireJob(db, job.id)).setup_artifacts ?? []);
      const wantBaseline = input.baseline_on_failure ?? config.qa.baseline_on_failure;
      const failing = results.filter((r) => r.status !== "pass");
      if (wantBaseline && failing.length) {
        await onProgress?.(`baseline: re-running ${failing.length} failing check(s) on the base commit`);
        const session = new BaselineSession(db, {
          repoRoot: job.repo_root, baseCommit: job.base_commit, project, tmpDir: loaded.paths.tmp, logDir: dir, env,
          defaultTimeoutMin: config.limits.check_timeout_min, setupTimeoutMin: config.limits.setup_timeout_min,
        });
        try {
          for (const r of failing) r.baseline = await session.classify({ name: r.name, cmd: r.cmd, timeout_min: checks.find((c) => c.name === r.name)?.timeout_min });
        } finally {
          await session.close();
        }
      }
      const ranAt = new Date().toISOString();
      db.tx(() => {
        for (const r of results) {
          db.run("INSERT INTO checks (job_id, n, name, cmd, status, exit_code, duration_ms, baseline, log_path, ran_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
            job.id, n, r.name, r.cmd, r.status, r.exit_code, Math.round(r.duration_s * 1000), r.baseline, r.log_path, ranAt,
          ]);
        }
      });
      const lw = latestWorkerRound(db, job.id);
      let mismatches: unknown[] = [];
      if (lw) {
        const brief = roundBrief(lw);
        if (brief) {
          const acceptance = parseWorkOrder(readWorkOrder(ctx, job)).acceptance.map((a) => ({ id: a.id, verify: a.verify }));
          const next = applyChecksToBrief(brief, n, results, roundReport(lw), acceptance);
          db.run("UPDATE rounds SET qa_brief_json = ? WHERE job_id = ? AND n = ?", [JSON.stringify(next), job.id, lw.n]);
          writeJson(path.join(roundDir(home, job.id, lw.n), "qa-brief.json"), next);
          mismatches = next.report_mismatches.filter((m) => m.type === "claimed_pass_but_fails");
        }
      }
      return {
        job_id: job.id, round: n, all_passed: results.every((r) => r.status === "pass"), results: results.map(compact),
        claimed_pass_but_fails: mismatches, ...(sideEffects.length ? { check_side_effects: { reverted: sideEffects.slice(0, 30), note: "checks modified files; the changes were reverted" } } : {}),
        fix_budget: fix, fix_budget_exceeded: fix?.exceeded ?? false,
      };
    });
  }
  if (input.repo_path) {
    const root = await repoRootOf(input.repo_path);
    if (!root) throw new OrchError("not_a_repo", `${input.repo_path} is not a git repository.`, "Wrong path.", "Pass a repository path or a job_id.");
    const { project } = loadProjectConfig(root);
    let checks: CheckSpec[] = project.checks;
    if (input.names?.length) checks = checks.filter((c) => input.names!.includes(c.name));
    checks = [...checks, ...extras(input)];
    if (!checks.length) return { repo_path: root, results: [], all_passed: true, note: "No checks configured for this repo; pass extra commands." };
    const env = workerBaseEnv(project.env_passthrough).env;
    const dir = path.join(home, "logs", `checks-${crypto.createHash("sha1").update(root).digest("hex").slice(0, 6)}`, new Date().toISOString().replace(/[:.]/g, "-"));
    fs.mkdirSync(dir, { recursive: true });
    const results: CheckResult[] = [];
    for (const [i, c] of checks.entries()) {
      await onProgress?.(`check ${i + 1}/${checks.length}: ${c.name}`);
      results.push(await runCheck(c, { cwd: root, env, logFile: path.join(dir, `${c.name}.log`), defaultTimeoutMin: config.limits.check_timeout_min }));
    }
    return { repo_path: root, all_passed: results.every((r) => r.status === "pass"), results: results.map(compact) };
  }
  throw new OrchError("invalid_input", "run_checks needs job_id or repo_path.", "Neither was given.", "Pass job_id (job worktree) or repo_path (your checkout).");
}
