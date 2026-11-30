import { spawn, execFileSync } from "node:child_process";

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string | Buffer;
  /** Cap on captured stdout/stderr bytes each (default 64 MB). Excess is dropped, `truncated` is set. */
  maxBuffer?: number;
  /** Run in its own process group so a timeout can kill the whole tree. */
  group?: boolean;
  /** Called with each stdout/stderr chunk (for streaming logs). */
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  /** Grace period between SIGTERM and SIGKILL on timeout (default 15 s). */
  killGraceMs?: number;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutBuf: Buffer;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  spawnError?: Error;
}

/**
 * Spawn a process with an argument array (never a shell) and collect its output.
 * Never throws for non-zero exits; callers inspect `code`.
 */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const started = Date.now();
  const maxBuffer = opts.maxBuffer ?? 64 * 1024 * 1024;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        detached: opts.group ?? false,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        code: null, signal: null, stdout: "", stderr: String(err), stdoutBuf: Buffer.alloc(0),
        timedOut: false, truncated: false, durationMs: Date.now() - started, spawnError: err as Error,
      });
      return;
    }
    const out: Buffer[] = [];
    const errb: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timer: NodeJS.Timeout | undefined;

    child.stdout!.on("data", (c: Buffer) => {
      opts.onStdout?.(c);
      if (outLen + c.length > maxBuffer) { truncated = true; return; }
      out.push(c); outLen += c.length;
    });
    child.stderr!.on("data", (c: Buffer) => {
      opts.onStderr?.(c);
      if (errLen + c.length > maxBuffer) { truncated = true; return; }
      errb.push(c); errLen += c.length;
    });
    child.stdin!.on("error", () => { /* EPIPE when the child exits early */ });
    if (opts.input !== undefined) child.stdin!.end(opts.input);
    else child.stdin!.end();

    const kill = (sig: NodeJS.Signals) => {
      try {
        if (opts.group && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch { /* already gone */ }
    };
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        kill("SIGTERM");
        killTimer = setTimeout(() => kill("SIGKILL"), opts.killGraceMs ?? 15_000);
      }, opts.timeoutMs);
    }
    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      // Make sure nothing from a timed-out group survives.
      if (timedOut && opts.group && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
      }
      const stdoutBuf = Buffer.concat(out);
      resolve({
        code, signal, stdout: stdoutBuf.toString("utf8"), stderr: Buffer.concat(errb).toString("utf8"), stdoutBuf,
        timedOut, truncated, durationMs: Date.now() - started, spawnError,
      });
    };
    child.on("error", (err) => finish(null, null, err));
    child.on("close", (code, signal) => finish(code, signal));
  });
}

/** Run `/bin/sh -c <cmd>` for trusted, user/Claude-authored command strings (checks, setup). */
export function runShell(cmd: string, opts: RunOptions = {}): Promise<RunResult> {
  return run("/bin/sh", ["-c", cmd], { group: true, ...opts });
}

/** True when a process with this pid exists (EPERM counts as alive). */
export function pidAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True when any process in the process group exists. */
export function groupAlive(pgid: number | null | undefined): boolean {
  if (!pgid || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function killGroup(pgid: number | null | undefined, sig: NodeJS.Signals): boolean {
  if (!pgid || pgid <= 0) return false;
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
}

/**
 * Process start time as reported by `ps -o lstart=`. Used with the pid to guard
 * against PID reuse (NFR-REL-3). Returns null when the process does not exist.
 */
export function processStartTime(pid: number): string | null {
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
    });
    const s = out.trim().replace(/\s+/g, " ");
    return s.length ? s : null;
  } catch {
    return null;
  }
}

/** Alive and, when a start time was recorded, still the same process. */
export function processMatches(pid: number | null | undefined, started: string | null | undefined): boolean {
  if (!pidAlive(pid)) return false;
  if (!started) return true;
  const now = processStartTime(pid!);
  if (now === null) return false;
  return now === started;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

/**
 * macOS: hold a power assertion (`caffeinate -i -s -w <pid>`) so idle sleep cannot freeze a
 * running worker; -s also blocks system sleep on AC power. `-w` ties it to this process, so it
 * ends on its own even if we crash. No-op elsewhere or when caffeinate is missing.
 */
export function keepAwake(): { stop: () => void } | null {
  if (process.platform !== "darwin") return null;
  try {
    const child = spawn("/usr/bin/caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore", detached: false });
    child.on("error", () => { /* caffeinate unavailable: best effort */ });
    child.unref();
    return {
      stop: () => {
        try {
          child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
      },
    };
  } catch {
    return null;
  }
}
