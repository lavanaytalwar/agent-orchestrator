import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

let cachedPkgRoot: string | undefined;
/** The Orchestrator package root (holds package.json, config/, skill/, dist/). */
export function pkgRoot(): string {
  if (cachedPkgRoot) return cachedPkgRoot;
  if (process.env.ORCH_PKG_ROOT) return (cachedPkgRoot = process.env.ORCH_PKG_ROOT);
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const pj = path.join(dir, "package.json");
    if (fs.existsSync(pj)) {
      try {
        const name = JSON.parse(fs.readFileSync(pj, "utf8")).name;
        if (name === "orchestrator") return (cachedPkgRoot = dir);
      } catch {
        /* keep walking */
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return (cachedPkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
}

/** Path of the runner entry point used when spawning detached runners. */
export function runnerScript(): string {
  return process.env.ORCH_RUNNER_PATH ?? path.join(pkgRoot(), "dist", "runner.js");
}

export interface OrchPaths {
  home: string;
  db: string;
  tmp: string;
  logs: string;
  jobs: string;
  worktrees: string;
}

export function orchPaths(home: string): OrchPaths {
  return {
    home,
    db: path.join(home, "state.db"),
    tmp: path.join(home, "tmp"),
    logs: path.join(home, "logs"),
    jobs: path.join(home, "jobs"),
    worktrees: path.join(home, "worktrees"),
  };
}

export function jobDir(home: string, jobId: string): string {
  return path.join(home, "jobs", jobId);
}

export function roundDir(home: string, jobId: string, n: number): string {
  return path.join(home, "jobs", jobId, `round-${n}`);
}

export function checksDir(home: string, jobId: string, n: number): string {
  return path.join(home, "jobs", jobId, "checks", `round-${n}`);
}

/** `~/.orchestrator/worktrees/<repo-name>-<sha1(repo_root)[0:6]>/<job_id>` (§11.1). */
export function worktreePath(home: string, repoRoot: string, jobId: string): string {
  const hash = crypto.createHash("sha1").update(repoRoot).digest("hex").slice(0, 6);
  const name = path.basename(repoRoot).replace(/[^A-Za-z0-9._-]/g, "_") || "repo";
  return path.join(home, "worktrees", `${name}-${hash}`, jobId);
}
