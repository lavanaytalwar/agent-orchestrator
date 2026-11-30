import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { CheckSpec } from "../core/types.js";
import type { ProjectConfig } from "../core/config.js";
import type { Db } from "../state/db.js";
import { runShell } from "../util/proc.js";
import { ensureDir, tailFile } from "../util/fsx.js";
import { redact } from "../security/redact.js";
import { addDetachedWorktree, removeWorktree } from "../git/worktree.js";
import { runSetup } from "../git/setup.js";

export type CheckStatus = "pass" | "fail" | "timeout" | "error";

export interface CheckResult {
  name: string;
  cmd: string;
  status: CheckStatus;
  exit_code: number | null;
  duration_s: number;
  baseline: "regression" | "pre_existing" | null;
  tail: string;
  log_path: string;
}

export interface RunCheckOptions {
  cwd: string;
  env: Record<string, string>;
  logFile: string;
  defaultTimeoutMin: number;
  tailLines?: number;
}

/**
 * Run one check in a directory, independently of the worker (§9.3, FR-QA-2).
 * The command text is trusted (project config or Claude's work order) and runs
 * via /bin/sh in its own process group; no untrusted input is interpolated.
 */
export async function runCheck(check: CheckSpec, opts: RunCheckOptions): Promise<CheckResult> {
  ensureDir(path.dirname(opts.logFile));
  fs.writeFileSync(opts.logFile, `$ ${check.cmd}\n`);
  const timeoutMs = (check.timeout_min ?? opts.defaultTimeoutMin) * 60_000;
  const append = (c: Buffer) => fs.appendFileSync(opts.logFile, redact(c.toString("utf8")));
  const res = await runShell(check.cmd, {
    cwd: opts.cwd,
    env: { ...opts.env, CI: "true" },
    timeoutMs,
    killGraceMs: 5000,
    maxBuffer: 1024 * 1024,
    onStdout: append,
    onStderr: append,
  });
  let status: CheckStatus;
  if (res.spawnError) status = "error";
  else if (res.timedOut) status = "timeout";
  else status = res.code === 0 ? "pass" : "fail";
  fs.appendFileSync(opts.logFile, `\n→ ${status} (exit ${res.code ?? "none"}${res.signal ? `, ${res.signal}` : ""}) in ${(res.durationMs / 1000).toFixed(1)} s\n`);
  return {
    name: check.name,
    cmd: check.cmd,
    status,
    exit_code: res.code,
    duration_s: Math.round(res.durationMs / 100) / 10,
    baseline: null,
    tail: tailFile(opts.logFile, opts.tailLines ?? 60),
    log_path: opts.logFile,
  };
}

export function cmdHash(cmd: string): string {
  return crypto.createHash("sha1").update(cmd).digest("hex").slice(0, 16);
}

/**
 * Baseline-on-failure (FR-QA-3): re-run a failing check on the base commit in a
 * temporary worktree and classify the failure as `regression` or `pre_existing`.
 * Results are cached per (base_commit, check, command hash).
 */
export class BaselineSession {
  private wt: string | null = null;
  private setupFailed = false;

  constructor(
    private readonly db: Db,
    private readonly opts: {
      repoRoot: string;
      baseCommit: string;
      project: ProjectConfig;
      tmpDir: string;
      logDir: string;
      env: Record<string, string>;
      defaultTimeoutMin: number;
      setupTimeoutMin: number;
    },
  ) {}

  async classify(check: CheckSpec): Promise<"regression" | "pre_existing" | null> {
    const hash = cmdHash(check.cmd);
    const cached = this.db.get<{ status: string }>(
      "SELECT status FROM baseline_cache WHERE base_commit = ? AND check_name = ? AND cmd_hash = ?",
      [this.opts.baseCommit, check.name, hash],
    );
    let status = cached?.status;
    if (!status) {
      const wt = await this.worktree();
      if (!wt) return null;
      const r = await runCheck(check, {
        cwd: wt,
        env: this.opts.env,
        logFile: path.join(this.opts.logDir, `${check.name}.baseline.log`),
        defaultTimeoutMin: this.opts.defaultTimeoutMin,
      });
      status = r.status;
      if (status !== "error") {
        this.db.run(
          "INSERT INTO baseline_cache(base_commit, check_name, cmd_hash, status, ran_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET status = excluded.status, ran_at = excluded.ran_at",
          [this.opts.baseCommit, check.name, hash, status, new Date().toISOString()],
        );
      }
    }
    if (status === "pass") return "regression";
    if (status === "fail" || status === "timeout") return "pre_existing";
    return null;
  }

  private async worktree(): Promise<string | null> {
    if (this.wt) return this.wt;
    if (this.setupFailed) return null;
    const wt = path.join(this.opts.tmpDir, `baseline-${this.opts.baseCommit.slice(0, 10)}-${crypto.randomBytes(3).toString("hex")}`);
    try {
      await addDetachedWorktree(this.opts.repoRoot, wt, this.opts.baseCommit);
      const setup = await runSetup({
        repoRoot: this.opts.repoRoot,
        wt,
        project: this.opts.project,
        logFile: path.join(this.opts.logDir, "baseline-setup.log"),
        timeoutMs: this.opts.setupTimeoutMin * 60_000,
        env: this.opts.env,
      });
      if (!setup.ok) {
        this.setupFailed = true;
        await removeWorktree(this.opts.repoRoot, wt);
        return null;
      }
      this.wt = wt;
      return wt;
    } catch {
      this.setupFailed = true;
      return null;
    }
  }

  async close(): Promise<void> {
    if (this.wt) {
      await removeWorktree(this.opts.repoRoot, this.wt);
      this.wt = null;
    }
  }
}
