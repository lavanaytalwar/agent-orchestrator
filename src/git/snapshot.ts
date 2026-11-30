import fs from "node:fs";
import path from "node:path";
import { git, gitTrim, hasCommits, headCommit } from "./git.js";
import { ensureDir } from "../util/fsx.js";

export interface Snapshot {
  baseCommit: string;
  /** HEAD at snapshot time (the parent of a synthetic snapshot). */
  sourceHead: string;
  dirty: boolean;
  untrackedBytes: number;
  warnings: string[];
}

const ORCH_IDENT = {
  GIT_AUTHOR_NAME: "Orchestrator",
  GIT_AUTHOR_EMAIL: "orchestrator@localhost",
  GIT_COMMITTER_NAME: "Orchestrator",
  GIT_COMMITTER_EMAIL: "orchestrator@localhost",
};

/**
 * Base snapshot (§11.2, FR-GIT-1). Clean tree → HEAD. Dirty tree → a synthetic
 * commit of the working tree (tracked edits plus untracked, non-ignored files)
 * built with a temporary index, so the user's index and files never change.
 */
export async function createSnapshot(repoRoot: string, tmpDir: string, label: string): Promise<Snapshot> {
  if (!(await hasCommits(repoRoot))) {
    throw new Error("The repository has no commits yet. Create a first commit (or dispatch with init_git: true after the user agrees).");
  }
  const head = (await headCommit(repoRoot))!;
  const status = await git(["status", "--porcelain", "--untracked-files=normal"], { cwd: repoRoot });
  if (status.trim().length === 0) {
    return { baseCommit: head, sourceHead: head, dirty: false, untrackedBytes: 0, warnings: [] };
  }

  ensureDir(tmpDir);
  const tmpIndex = path.join(tmpDir, `index.${process.pid}.${Math.random().toString(36).slice(2, 10)}`);
  const warnings: string[] = [];
  try {
    // Start from a copy of the real index: its stat cache keeps `git add -A` fast on
    // big repos, and its skip-worktree bits keep sparse checkouts correct. Fall back
    // to HEAD's tree. `git add -A` then makes the temp index match the working tree.
    const realIndex = path.resolve(repoRoot, await gitTrim(["rev-parse", "--git-path", "index"], { cwd: repoRoot }));
    let seeded = false;
    try {
      fs.copyFileSync(realIndex, tmpIndex);
      seeded = true;
    } catch {
      seeded = false;
    }
    const env = { GIT_INDEX_FILE: tmpIndex };
    if (!seeded) await git(["read-tree", "HEAD"], { cwd: repoRoot, env });
    await git(["add", "-A"], { cwd: repoRoot, env });
    const tree = await gitTrim(["write-tree"], { cwd: repoRoot, env });
    const headTree = await gitTrim(["rev-parse", "HEAD^{tree}"], { cwd: repoRoot });
    if (tree === headTree) {
      return { baseCommit: head, sourceHead: head, dirty: false, untrackedBytes: 0, warnings };
    }
    const commit = await gitTrim(["commit-tree", tree, "-p", head, "-m", `orch snapshot for ${label}`], {
      cwd: repoRoot,
      env: ORCH_IDENT,
    });
    const untrackedBytes = await untrackedSize(repoRoot);
    if (untrackedBytes > 50 * 1024 * 1024) {
      warnings.push(`The snapshot includes ${(untrackedBytes / 1048576).toFixed(0)} MB of untracked files. Consider adding large artifacts to .gitignore.`);
    }
    return { baseCommit: commit, sourceHead: head, dirty: true, untrackedBytes, warnings };
  } finally {
    fs.rmSync(tmpIndex, { force: true });
    fs.rmSync(`${tmpIndex}.lock`, { force: true });
  }
}

async function untrackedSize(repoRoot: string): Promise<number> {
  const out = await git(["ls-files", "--others", "--exclude-standard", "-z"], { cwd: repoRoot });
  let total = 0;
  for (const f of out.split("\0").filter(Boolean)) {
    try {
      total += fs.statSync(path.join(repoRoot, f)).size;
    } catch {
      /* vanished */
    }
  }
  return total;
}
