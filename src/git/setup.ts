import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { run, runShell } from "../util/proc.js";
import { ensureDir, exists } from "../util/fsx.js";
import { redact } from "../security/redact.js";
import type { ProjectConfig } from "../core/config.js";

const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lockb", "bun.lock"];

function hashFile(p: string): string | null {
  try {
    return crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex");
  } catch {
    return null;
  }
}

/** clone_dirs is only safe when the lockfiles match between the user's checkout and the worktree. */
export function lockfilesMatch(a: string, b: string): boolean {
  for (const lf of LOCKFILES) {
    const ha = hashFile(path.join(a, lf));
    const hb = hashFile(path.join(b, lf));
    if (ha !== hb) return false;
  }
  return true;
}

/** Copy-on-write clone (APFS `cp -c`, Linux reflink) with a plain-copy fallback (NFR-PORT-1). */
export async function cloneDir(src: string, dst: string): Promise<"clone" | "reflink" | "copy"> {
  ensureDir(path.dirname(dst));
  if (process.platform === "darwin") {
    const r = await run("cp", ["-c", "-R", src, dst], { timeoutMs: 600_000 });
    if (r.code === 0) return "clone";
  } else if (process.platform === "linux") {
    const r = await run("cp", ["-R", "--reflink=auto", src, dst], { timeoutMs: 600_000 });
    if (r.code === 0) return "reflink";
  }
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
  return "copy";
}

export interface SetupOptions {
  repoRoot: string;
  wt: string;
  project: ProjectConfig;
  logFile: string;
  timeoutMs: number;
  env: Record<string, string>;
}

export interface SetupResult {
  ok: boolean;
  error?: string;
  notes: string[];
}

/**
 * Dependency setup outside the worker sandbox (§11.3, FR-GIT-2): clone_dirs, setup
 * commands (network allowed), copy_files. Everything is logged to setup.log.
 */
export async function runSetup(opts: SetupOptions): Promise<SetupResult> {
  const { repoRoot, wt, project } = opts;
  ensureDir(path.dirname(opts.logFile));
  const logLine = (s: string) => fs.appendFileSync(opts.logFile, redact(s.endsWith("\n") ? s : s + "\n"));
  const notes: string[] = [];
  const deadline = Date.now() + opts.timeoutMs;

  for (const dir of project.clone_dirs) {
    const src = path.join(repoRoot, dir);
    const dst = path.join(wt, dir);
    if (!exists(src)) {
      logLine(`clone_dirs: ${dir} not present in the checkout; skipped`);
      continue;
    }
    if (exists(dst)) {
      logLine(`clone_dirs: ${dir} already exists in the worktree; skipped`);
      continue;
    }
    if (!lockfilesMatch(repoRoot, wt)) {
      logLine(`clone_dirs: lockfiles differ between checkout and snapshot; not cloning ${dir}`);
      notes.push(`skipped clone of ${dir} (lockfile changed)`);
      continue;
    }
    const how = await cloneDir(src, dst);
    logLine(`clone_dirs: ${dir} → ${how}`);
    notes.push(`${dir}: ${how}`);
  }

  for (const cmd of project.setup) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      logLine(`setup timed out before: ${cmd}`);
      return { ok: false, error: `setup timed out before running "${cmd}"`, notes };
    }
    logLine(`$ ${cmd}`);
    const res = await runShell(cmd, {
      cwd: wt,
      env: { ...opts.env, CI: "true" },
      timeoutMs: remaining,
      killGraceMs: 5000,
      onStdout: (c) => fs.appendFileSync(opts.logFile, redact(c.toString("utf8"))),
      onStderr: (c) => fs.appendFileSync(opts.logFile, redact(c.toString("utf8"))),
    });
    logLine(`→ exit ${res.code}${res.timedOut ? " (timeout)" : ""} in ${(res.durationMs / 1000).toFixed(1)} s`);
    if (res.code !== 0) {
      return { ok: false, error: `setup command failed (exit ${res.code}${res.timedOut ? ", timed out" : ""}): ${cmd}`, notes };
    }
  }

  for (const f of project.copy_files) {
    const src = path.join(repoRoot, f);
    if (!exists(src)) {
      logLine(`copy_files: ${f} not found; skipped`);
      continue;
    }
    const dst = path.join(wt, f);
    ensureDir(path.dirname(dst));
    fs.cpSync(src, dst, { recursive: true });
    logLine(`copy_files: ${f} copied`);
  }
  return { ok: true, notes };
}
