import fs from "node:fs";
import path from "node:path";
import { git, gitRaw } from "./git.js";
import { ensureDir, exists } from "../util/fsx.js";

/** `git worktree add -b orch/<job_id> <wt> <base>` plus submodules (§11.3). */
export async function addJobWorktree(repoRoot: string, wt: string, branch: string, commit: string): Promise<string[]> {
  const notes: string[] = [];
  ensureDir(path.dirname(wt));
  await git(["worktree", "add", "--quiet", "-b", branch, wt, commit], { cwd: repoRoot, timeoutMs: 600_000 });
  if (exists(path.join(wt, ".gitmodules"))) {
    const res = await gitRaw(["submodule", "update", "--init", "--recursive"], { cwd: wt, allowFail: true, timeoutMs: 600_000 });
    notes.push(res.code === 0 ? "submodules initialized" : `submodule init failed: ${res.stderr.trim()}`);
  }
  return notes;
}

/** Detached worktree for baseline checks and finalize previews. */
export async function addDetachedWorktree(repoRoot: string, wt: string, commit: string): Promise<void> {
  ensureDir(path.dirname(wt));
  await git(["worktree", "add", "--quiet", "--detach", wt, commit], { cwd: repoRoot, timeoutMs: 600_000 });
}

export interface RemoveResult {
  removed: boolean;
  locked?: boolean;
  error?: string;
}

/** Remove a worktree; a locked worktree is reported, never forced (§11.7). */
export async function removeWorktree(repoRoot: string, wt: string): Promise<RemoveResult> {
  if (!exists(wt)) {
    await gitRaw(["worktree", "prune"], { cwd: repoRoot, allowFail: true });
    return { removed: true };
  }
  const res = await gitRaw(["worktree", "remove", "--force", wt], { cwd: repoRoot, allowFail: true, timeoutMs: 300_000 });
  if (res.code === 0) return { removed: true };
  const err = res.stderr.trim();
  if (/locked/i.test(err)) return { removed: false, locked: true, error: err };
  // Not a registered worktree (e.g. half-created): delete the directory and prune.
  if (/is not a working tree|not a .*worktree/i.test(err)) {
    fs.rmSync(wt, { recursive: true, force: true });
    await gitRaw(["worktree", "prune"], { cwd: repoRoot, allowFail: true });
    return { removed: true };
  }
  return { removed: false, error: err };
}

export async function deleteBranch(repoRoot: string, branch: string): Promise<boolean> {
  const res = await gitRaw(["branch", "-D", branch], { cwd: repoRoot, allowFail: true });
  return res.code === 0;
}

export async function pruneWorktrees(repoRoot: string): Promise<void> {
  await gitRaw(["worktree", "prune"], { cwd: repoRoot, allowFail: true });
}
