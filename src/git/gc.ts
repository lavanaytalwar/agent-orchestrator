import fs from "node:fs";
import type { Db } from "../state/db.js";
import type { JobRow } from "../core/types.js";
import { branchExists } from "./git.js";
import { deleteBranch, pruneWorktrees, removeWorktree } from "./worktree.js";
import { jobDir } from "../util/paths.js";
import { exists } from "../util/fsx.js";

export interface GcResult {
  job_id: string;
  worktree_removed: boolean;
  branch_deleted: boolean;
  artifacts_removed: boolean;
  error?: string;
}

/**
 * Remove finalized worktrees, branches and job artifacts older than the cutoff
 * (FR-GIT-6, §11.7). Job, round and QA rows are kept: aggregate stats feed routing.
 */
export async function gcFinalized(db: Db, home: string, olderThanMs: number, dryRun: boolean): Promise<GcResult[]> {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  const jobs = db.all<JobRow>(
    "SELECT * FROM jobs WHERE status = 'finalized' AND gc_at IS NULL AND finalized_at IS NOT NULL AND finalized_at < ? ORDER BY finalized_at",
    [cutoff],
  );
  const results: GcResult[] = [];
  const repos = new Set<string>();
  for (const job of jobs) {
    const r: GcResult = { job_id: job.id, worktree_removed: false, branch_deleted: false, artifacts_removed: false };
    if (dryRun) {
      r.worktree_removed = exists(job.worktree);
      r.artifacts_removed = exists(jobDir(home, job.id));
      results.push(r);
      continue;
    }
    try {
      if (exists(job.repo_root)) {
        repos.add(job.repo_root);
        if (exists(job.worktree)) {
          const rm = await removeWorktree(job.repo_root, job.worktree);
          r.worktree_removed = rm.removed;
          if (rm.locked) r.error = `worktree locked: ${rm.error}`;
        }
        if (await branchExists(job.repo_root, job.branch)) r.branch_deleted = await deleteBranch(job.repo_root, job.branch);
      }
      const dir = jobDir(home, job.id);
      if (exists(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        r.artifacts_removed = true;
      }
      db.tx(() => {
        db.run("DELETE FROM events WHERE job_id = ?", [job.id]);
        db.run("DELETE FROM checks WHERE job_id = ?", [job.id]);
        db.run("UPDATE jobs SET gc_at = ? WHERE id = ?", [new Date().toISOString(), job.id]);
      });
    } catch (err) {
      r.error = (err as Error).message;
    }
    results.push(r);
  }
  for (const repo of repos) await pruneWorktrees(repo);
  return results;
}
