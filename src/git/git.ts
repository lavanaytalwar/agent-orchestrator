import { run, type RunResult } from "../util/proc.js";
import { gitEnv } from "../security/env.js";

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly code: number | null,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitOptions {
  cwd: string;
  env?: Record<string, string>;
  input?: string | Buffer;
  timeoutMs?: number;
  /** Return the result instead of throwing on a non-zero exit. */
  allowFail?: boolean;
}

/** Flags that keep server-side git operations away from user hooks, signing and pagers. */
export const SAFE_GIT_FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "core.pager=cat"];

export async function gitRaw(args: string[], opts: GitOptions): Promise<RunResult> {
  const res = await run("git", [...SAFE_GIT_FLAGS, ...args], {
    cwd: opts.cwd,
    env: gitEnv(opts.env),
    input: opts.input,
    timeoutMs: opts.timeoutMs ?? 120_000,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (!opts.allowFail && res.code !== 0) {
    const msg = (res.stderr || res.stdout || res.spawnError?.message || "").trim();
    throw new GitError(`git ${args.join(" ")} failed (exit ${res.code}): ${msg}`, args, res.code, res.stderr);
  }
  return res;
}

export async function git(args: string[], opts: GitOptions): Promise<string> {
  const res = await gitRaw(args, opts);
  return res.stdout;
}

export async function gitTrim(args: string[], opts: GitOptions): Promise<string> {
  return (await git(args, opts)).trim();
}

export async function gitVersion(): Promise<string | null> {
  const res = await run("git", ["--version"], { timeoutMs: 10_000 });
  if (res.code !== 0) return null;
  const m = /git version (\d+\.\d+(?:\.\d+)?)/.exec(res.stdout);
  return m ? m[1]! : res.stdout.trim();
}

export function versionAtLeast(v: string, min: string): boolean {
  const a = v.split(".").map((x) => parseInt(x, 10) || 0);
  const b = min.split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** Resolve the top-level directory of the repo containing `p`, or null when not a repo. */
export async function repoRootOf(p: string): Promise<string | null> {
  const res = await gitRaw(["rev-parse", "--show-toplevel"], { cwd: p, allowFail: true });
  if (res.code !== 0) return null;
  return res.stdout.trim();
}

export async function hasCommits(repo: string): Promise<boolean> {
  const res = await gitRaw(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: repo, allowFail: true });
  return res.code === 0;
}

export async function revParse(repo: string, ref: string): Promise<string | null> {
  const res = await gitRaw(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: repo, allowFail: true });
  return res.code === 0 ? res.stdout.trim() : null;
}

export async function headCommit(repo: string): Promise<string | null> {
  return revParse(repo, "HEAD");
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  const res = await gitRaw(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo, allowFail: true });
  return res.code === 0;
}

/** Porcelain status of a worktree (never takes optional locks). */
export async function statusPorcelain(cwd: string): Promise<string> {
  return git(["status", "--porcelain", "--untracked-files=normal"], { cwd });
}

export async function isClean(cwd: string): Promise<boolean> {
  return (await statusPorcelain(cwd)).trim().length === 0;
}

/** All file paths in a commit (NUL-separated listing, so odd names survive). */
export async function lsTree(repo: string, commit: string): Promise<string[]> {
  const out = await git(["ls-tree", "-r", "--name-only", "-z", commit], { cwd: repo });
  return out.split("\0").filter(Boolean);
}

/** File content at a commit, or null when absent. */
export async function showFile(repo: string, commit: string, file: string): Promise<string | null> {
  const res = await gitRaw(["show", `${commit}:${file}`], { cwd: repo, allowFail: true });
  return res.code === 0 ? res.stdout : null;
}

export async function blobSize(repo: string, commit: string, file: string): Promise<number | null> {
  const res = await gitRaw(["cat-file", "-s", `${commit}:${file}`], { cwd: repo, allowFail: true });
  return res.code === 0 ? Number(res.stdout.trim()) : null;
}
