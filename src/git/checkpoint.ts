import fs from "node:fs";
import path from "node:path";
import { git, gitRaw, gitTrim } from "./git.js";

export interface CheckpointResult {
  commit: string;
  changed: boolean;
}

/**
 * Checkpoint commit on the job branch after each worker round and each QA-fix
 * round (§11.4, FR-GIT-3). Attributed to the actor and tagged with trailers.
 * Hooks are skipped (`--no-verify` plus a null hooksPath); signing is disabled.
 */
export async function checkpoint(wt: string, opts: { jobId: string; n: number; actor: string; exclude?: string[] }): Promise<CheckpointResult> {
  // Setup outputs (made outside the worker, not gitignored) are never attributed to a round.
  const excludes = (opts.exclude ?? []).map((p) => `:(exclude,literal)${p.replace(/\/+$/, "")}`);
  await git(["add", "-A", "--", ".", ...excludes], { cwd: wt, timeoutMs: 600_000 });
  const staged = await gitRaw(["diff", "--cached", "--quiet"], { cwd: wt, allowFail: true });
  if (staged.code === 0) {
    return { commit: await gitTrim(["rev-parse", "HEAD"], { cwd: wt }), changed: false };
  }
  await git(
    [
      "commit", "--quiet", "--no-verify",
      "-m", `orch(${opts.jobId}) round ${opts.n}: ${opts.actor}`,
      "--trailer", `Orch-Job: ${opts.jobId}`,
      "--trailer", `Orch-Round: ${opts.n}`,
      "--trailer", `Orch-Actor: ${opts.actor}`,
    ],
    {
      cwd: wt,
      env: {
        GIT_AUTHOR_NAME: `orch-${opts.actor}`,
        GIT_AUTHOR_EMAIL: "orchestrator@localhost",
        GIT_COMMITTER_NAME: "Orchestrator",
        GIT_COMMITTER_EMAIL: "orchestrator@localhost",
      },
      timeoutMs: 600_000,
    },
  );
  return { commit: await gitTrim(["rev-parse", "HEAD"], { cwd: wt }), changed: true };
}

/** True when the worktree has uncommitted (staged, unstaged or untracked) changes. */
export async function hasUncommitted(wt: string): Promise<boolean> {
  const out = await git(["status", "--porcelain", "--untracked-files=normal"], { cwd: wt });
  return out.trim().length > 0;
}

function covered(p: string, keep: string[]): boolean {
  return keep.some((k) => {
    const base = k.replace(/\/+$/, "");
    return p === base || p.startsWith(`${base}/`) || p === k;
  });
}

/**
 * Restore a worktree to its last commit: revert tracked edits and remove new non-ignored
 * files, except `keep` (setup outputs). Returns the paths that were reverted.
 */
export async function resetToHead(wt: string, keep: string[] = []): Promise<string[]> {
  const entries = (await dirtyEntries(wt)).filter((e) => !covered(e.path, keep));
  if (!entries.length) return [];
  const untracked = entries.filter((e) => e.xy === "??").map((e) => e.path);
  const tracked = entries.filter((e) => e.xy !== "??").map((e) => e.path);
  for (const p of tracked) {
    const r = await gitRaw(["checkout", "HEAD", "--", p], { cwd: wt, allowFail: true });
    if (r.code !== 0) {
      // Not in HEAD: a newly staged file. Unstage and remove it.
      await gitRaw(["rm", "--cached", "-q", "--ignore-unmatch", "--", p], { cwd: wt, allowFail: true });
      fs.rmSync(path.join(wt, p), { recursive: true, force: true });
    }
  }
  for (const p of untracked) fs.rmSync(path.join(wt, p), { recursive: true, force: true });
  return entries.map((e) => e.path);
}

export interface DirtyEntry {
  xy: string;
  path: string;
}

/** Uncommitted entries from NUL-separated porcelain output (untracked dirs end with "/"). */
export async function dirtyEntries(wt: string): Promise<DirtyEntry[]> {
  const out = await git(["status", "--porcelain", "-z", "--untracked-files=normal"], { cwd: wt });
  const parts = out.split("\0");
  const entries: DirtyEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e || e.length < 4) continue;
    const xy = e.slice(0, 2);
    entries.push({ xy, path: e.slice(3) });
    if (xy[0] === "R" || xy[0] === "C") i++; // skip the rename source
  }
  return entries;
}

/** Paths with uncommitted changes, optionally ignoring setup outputs. */
export async function dirtyPaths(wt: string, ignore: string[] = []): Promise<string[]> {
  return (await dirtyEntries(wt)).map((e) => e.path).filter((p) => !covered(p, ignore));
}
