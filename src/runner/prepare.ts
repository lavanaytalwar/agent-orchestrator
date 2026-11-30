import fs from "node:fs";
import path from "node:path";
import type { Ctx } from "../core/context.js";
import type { JobRow, RoundRow } from "../core/types.js";
import { loadProjectConfig } from "../core/config.js";
import { workerBaseEnv } from "../core/health.js";
import { getJob, headCheckpoint, jobOptions } from "../core/store.js";
import { dirtyPaths } from "../git/checkpoint.js";
import { addJobWorktree } from "../git/worktree.js";
import { branchExists, git, gitRaw } from "../git/git.js";
import { runSetup } from "../git/setup.js";
import { exists } from "../util/fsx.js";
import { roundDir } from "../util/paths.js";

export interface PrepareResult {
  ok: boolean;
  error?: string;
  notes: string[];
}

async function isWorktree(wt: string): Promise<boolean> {
  if (!exists(path.join(wt, ".git"))) return false;
  const r = await gitRaw(["rev-parse", "--is-inside-work-tree"], { cwd: wt, allowFail: true });
  return r.code === 0 && r.stdout.trim() === "true";
}

/**
 * Prepare phase (§11.3): create the job worktree on `orch/<job_id>` from the base
 * snapshot and run dependency setup outside the worker sandbox. Revisions reuse the
 * worktree; a missing one is recreated from the job branch.
 */
export async function prepare(ctx: Ctx, job: JobRow, round: RoundRow): Promise<PrepareResult> {
  const notes: string[] = [];
  if (await isWorktree(job.worktree)) return { ok: true, notes: ["worktree reused"] };
  const { project } = loadProjectConfig(job.repo_root);
  const hasBranch = await branchExists(job.repo_root, job.branch);
  try {
    if (hasBranch) {
      await git(["worktree", "prune"], { cwd: job.repo_root });
      await git(["worktree", "add", "--quiet", job.worktree, job.branch], { cwd: job.repo_root, timeoutMs: 600_000 });
      notes.push(`worktree recreated from ${job.branch} at ${headCheckpoint(ctx.db, job).slice(0, 12)}`);
    } else {
      notes.push(...(await addJobWorktree(job.repo_root, job.worktree, job.branch, job.base_commit)));
    }
  } catch (err) {
    return { ok: false, error: `could not create the worktree: ${(err as Error).message}`, notes };
  }
  const env = workerBaseEnv(project.env_passthrough).env;
  const setup = await runSetup({
    repoRoot: job.repo_root,
    wt: job.worktree,
    project,
    logFile: path.join(roundDir(ctx.loaded.home, job.id, round.n), "setup.log"),
    timeoutMs: ctx.loaded.config.limits.setup_timeout_min * 60_000,
    env,
  });
  notes.push(...setup.notes);
  if (!setup.ok) return { ok: false, error: setup.error, notes };
  // Whatever setup left behind (outside .gitignore) is not the worker's work: remember it so
  // checkpoints, QA-fix commits and check cleanup leave it out.
  const artifacts = await dirtyPaths(job.worktree);
  if (artifacts.length) {
    const opts = jobOptions(getJob(ctx.db, job.id)!);
    opts.setup_artifacts = artifacts;
    ctx.db.run("UPDATE jobs SET options_json = ? WHERE id = ?", [JSON.stringify(opts), job.id]);
    fs.appendFileSync(
      path.join(roundDir(ctx.loaded.home, job.id, round.n), "setup.log"),
      `setup left ${artifacts.length} non-ignored path(s); excluded from checkpoints: ${artifacts.join(", ")}\n`,
    );
    notes.push(`setup artifacts excluded: ${artifacts.join(", ")}`);
  }
  return { ok: true, notes };
}

/** AGENTS.md files from the root down; CLAUDE.md where a directory has no AGENTS.md (§10.4). */
export async function findInstructionFiles(wt: string): Promise<string[]> {
  const res = await gitRaw(["ls-files", "-z"], { cwd: wt, allowFail: true });
  if (res.code !== 0) return [];
  const byDir = new Map<string, { agents?: string; claude?: string }>();
  for (const f of res.stdout.split("\0")) {
    const base = path.posix.basename(f);
    if (base !== "AGENTS.md" && base !== "CLAUDE.md") continue;
    const dir = path.posix.dirname(f);
    const e = byDir.get(dir) ?? {};
    if (base === "AGENTS.md") e.agents = f;
    else e.claude = f;
    byDir.set(dir, e);
  }
  return [...byDir.entries()]
    .sort(([a], [b]) => (a === "." ? -1 : b === "." ? 1 : a.split("/").length - b.split("/").length || a.localeCompare(b)))
    .map(([, e]) => path.join(wt, (e.agents ?? e.claude)!));
}
