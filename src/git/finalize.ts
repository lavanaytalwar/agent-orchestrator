import fs from "node:fs";
import { gitRaw, revParse } from "./git.js";
import { changedNames } from "./diff.js";
import { uniq } from "../util/text.js";

/** Paths named in `git apply --check` failures. */
export function parseApplyConflicts(stderr: string): string[] {
  const paths: string[] = [];
  for (const raw of stderr.split("\n")) {
    const line = raw.trim();
    let m = /^error: patch failed: (.+):\d+$/.exec(line);
    if (m) {
      paths.push(m[1]!);
      continue;
    }
    m = /^error: (.+?): (?:patch does not apply|already exists in working directory|does not exist in working directory|No such file or directory|does not match index|wrong type)$/.exec(line);
    if (m) paths.push(m[1]!);
  }
  return uniq(paths);
}

export interface ApplyResult {
  ok: boolean;
  conflicts: string[];
  stderr: string;
}

/**
 * Apply a binary patch to a working tree without touching its index (§11.6).
 * `git apply` is atomic: either every hunk applies or nothing changes.
 */
export async function applyPatch(cwd: string, patchFile: string, opts: { check?: boolean } = {}): Promise<ApplyResult> {
  if (!fs.existsSync(patchFile) || fs.statSync(patchFile).size === 0) return { ok: true, conflicts: [], stderr: "" };
  const args = ["apply", "--binary", "--whitespace=nowarn"];
  if (opts.check) args.push("--check");
  args.push(patchFile);
  const res = await gitRaw(args, { cwd, allowFail: true, timeoutMs: 300_000 });
  if (res.code === 0) return { ok: true, conflicts: [], stderr: res.stderr };
  return { ok: false, conflicts: parseApplyConflicts(res.stderr), stderr: res.stderr.trim() };
}

export interface Drift {
  source_head: string | null;
  commits_since_base: number;
  overlapping_files: string[];
}

/**
 * How far the source branch moved since the job's base (FR-QA-9): commits since
 * `since` and which changed files overlap the job's files.
 */
export async function computeDrift(repoRoot: string, since: string, jobFiles: string[]): Promise<Drift> {
  const head = await revParse(repoRoot, "HEAD");
  if (!head) return { source_head: null, commits_since_base: 0, overlapping_files: [] };
  if (head === since) return { source_head: head.slice(0, 12), commits_since_base: 0, overlapping_files: [] };
  const cnt = await gitRaw(["rev-list", "--count", `${since}..${head}`], { cwd: repoRoot, allowFail: true });
  const commits = cnt.code === 0 ? Number(cnt.stdout.trim()) || 0 : 0;
  const changed = new Set(await changedNames(repoRoot, since, head));
  const overlap = jobFiles.filter((f) => changed.has(f));
  return { source_head: head.slice(0, 12), commits_since_base: commits, overlapping_files: overlap };
}
