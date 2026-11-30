import fs from "node:fs";
import readline from "node:readline";
import { spawn } from "node:child_process";
import type { Db } from "../state/db.js";
import { newParseState, summarizeEvent, type ExitInfo, type Invocation, type ParseState, type WorkerAdapter } from "../workers/adapter.js";
import { redact } from "../security/redact.js";
import { groupAlive, killGroup, sleep } from "../util/proc.js";
import { log } from "../util/log.js";

export type StopReason = "exited" | "timeout" | "stalled" | "cancelled";

/** A watchdog gap this long means the machine slept or the process was suspended (the tick is 250 ms). */
export const SUSPEND_GAP_MS = 30_000;
const WATCH_TICK_MS = 250;

/**
 * Stall and timeout clocks that pause over suspended time: when the watchdog notices a gap far
 * longer than its tick (the laptop slept), it shifts both clocks forward by the lost time, so a
 * worker that was making progress is not killed as stalled (or timed out) the moment the Mac wakes.
 */
export class WatchClock {
  private started: number;
  private lastEvent: number;
  private lastTick: number;

  constructor(now: number) {
    this.started = now;
    this.lastEvent = now;
    this.lastTick = now;
  }

  event(now: number): void {
    this.lastEvent = now;
  }

  /** Call on every watchdog tick; returns the suspended milliseconds it skipped (0 if none). */
  tick(now: number): number {
    const gap = now - this.lastTick;
    this.lastTick = now;
    if (gap <= SUSPEND_GAP_MS) return 0;
    const lost = gap - WATCH_TICK_MS;
    this.started += lost;
    this.lastEvent += lost;
    return lost;
  }

  elapsed(now: number): number {
    return now - this.started;
  }

  idle(now: number): number {
    return now - this.lastEvent;
  }
}

export interface ExecResult {
  exit: ExitInfo;
  reason: StopReason;
  state: ParseState;
  stderrTail: string;
  startedAt: string;
  endedAt: string;
  spawnError?: string;
}

export interface SuperviseOptions {
  db: Db;
  jobId: string;
  n: number;
  adapter: WorkerAdapter;
  inv: Invocation;
  eventsFile: string;
  stderrFile: string;
  timeoutMs: number;
  stallMs: number;
  killGraceMs: number;
  /** Continue numbering events after an earlier attempt or turn. */
  seqStart: number;
  /** Seed state (e.g. the session id) for repair turns. */
  state?: ParseState;
  onSpawn?: (pid: number) => void;
}

/**
 * Execute phase (§10.2, §12.3): spawn the worker in its own process group with no
 * shell, stream and redact its JSONL, batch normalized events into SQLite, and
 * enforce the hard timeout, the stall limit (doubled while a command runs) and
 * cancellation. Termination is SIGTERM to the group, then SIGKILL after the grace.
 */
export async function supervise(o: SuperviseOptions): Promise<ExecResult> {
  const state = o.state ?? newParseState();
  const startedAt = new Date().toISOString();
  const clock = new WatchClock(Date.now());
  let lastEventWall = Date.now();
  let seq = o.seqStart;
  let stderrTail = "";
  let stop: StopReason | null = null;
  let killTimer: NodeJS.Timeout | undefined;
  const batch: { seq: number; ts: string; kind: string; summary: string }[] = [];

  const eventsOut = fs.createWriteStream(o.eventsFile, { flags: "a" });
  const stderrOut = fs.createWriteStream(o.stderrFile, { flags: "a" });

  const flush = () => {
    if (!batch.length) return;
    const rows = batch.splice(0, batch.length);
    try {
      o.db.tx(() => {
        for (const r of rows) {
          o.db.run("INSERT OR REPLACE INTO events (job_id, n, seq, ts, kind, summary) VALUES (?, ?, ?, ?, ?, ?)", [o.jobId, o.n, r.seq, r.ts, r.kind, r.summary]);
        }
        o.db.run("UPDATE rounds SET last_event_at = ? WHERE job_id = ? AND n = ?", [new Date(lastEventWall).toISOString(), o.jobId, o.n]);
      });
    } catch (err) {
      log().warn({ err }, "event batch insert failed");
    }
  };

  let child;
  try {
    child = spawn(o.inv.bin, o.inv.argv, {
      cwd: o.inv.cwd,
      env: o.inv.env,
      detached: true,
      stdio: [o.inv.stdinFile ? "pipe" : "ignore", "pipe", "pipe"],
    });
  } catch (err) {
    eventsOut.end();
    stderrOut.end();
    return {
      exit: { code: null, signal: null }, reason: "exited", state, stderrTail: String(err), startedAt, endedAt: new Date().toISOString(),
      spawnError: (err as Error).message,
    };
  }
  const pgid = child.pid ?? 0;
  if (pgid) o.onSpawn?.(pgid);
  if (o.inv.stdinFile && child.stdin) {
    child.stdin.on("error", () => { /* worker closed stdin early */ });
    fs.createReadStream(o.inv.stdinFile).pipe(child.stdin);
  }

  const terminate = (reason: StopReason) => {
    if (stop) return;
    stop = reason;
    log().info({ job: o.jobId, n: o.n, reason }, "terminating worker group");
    killGroup(pgid, "SIGTERM");
    killTimer = setTimeout(() => killGroup(pgid, "SIGKILL"), o.killGraceMs);
  };

  const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
  // Created up front: stdout may close before the exit event fires.
  const rlClosed = new Promise<void>((r) => rl.once("close", () => r()));
  rl.on("line", (line) => {
    lastEventWall = Date.now();
    clock.event(lastEventWall);
    eventsOut.write(redact(line) + "\n");
    let evs;
    try {
      evs = o.adapter.parseLine(line, state);
    } catch (err) {
      evs = [{ kind: "unknown" as const, raw: `parser error: ${(err as Error).message}` }];
    }
    const ts = new Date().toISOString();
    for (const e of evs) batch.push({ seq: seq++, ts, kind: e.kind, summary: redact(summarizeEvent(e)) });
    if (batch.length >= 50) flush();
  });
  child.stderr!.on("data", (c: Buffer) => {
    const s = c.toString("utf8");
    stderrOut.write(redact(s));
    stderrTail = (stderrTail + s).slice(-64 * 1024);
  });

  let lastCancelCheck = 0;
  const flushTimer = setInterval(flush, 500);
  const watchdog = setInterval(() => {
    const now = Date.now();
    const lost = clock.tick(now);
    if (lost) log().info({ job: o.jobId, n: o.n, suspended_s: Math.round(lost / 1000) }, "resumed after suspend; stall and timeout clocks paused");
    if (clock.elapsed(now) > o.timeoutMs) return terminate("timeout");
    const stallLimit = state.commandsInFlight.size > 0 ? o.stallMs * 2 : o.stallMs;
    if (clock.idle(now) > stallLimit) return terminate("stalled");
    if (now - lastCancelCheck >= 1000) {
      lastCancelCheck = now;
      try {
        const row = o.db.get<{ cancel_requested: number }>("SELECT cancel_requested FROM jobs WHERE id = ?", [o.jobId]);
        if (row?.cancel_requested) terminate("cancelled");
      } catch {
        /* db busy; retry next tick */
      }
    }
  }, WATCH_TICK_MS);

  const exit = await new Promise<ExitInfo>((resolve) => {
    child.on("error", (err) => {
      stderrTail += `\nspawn error: ${err.message}`;
      resolve({ code: null, signal: null });
    });
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  // The worker has exited: stall/timeout no longer apply.
  clearInterval(watchdog);
  // cancel_job signals the worker group directly; attribute that exit to the cancellation.
  if (!stop) {
    try {
      const row = o.db.get<{ cancel_requested: number }>("SELECT cancel_requested FROM jobs WHERE id = ?", [o.jobId]);
      if (row?.cancel_requested) stop = "cancelled";
    } catch {
      /* best effort */
    }
  }
  // Let buffered stdout drain (bounded), then make sure no group member survives.
  await Promise.race([rlClosed, sleep(5000)]);
  if (groupAlive(pgid)) {
    killGroup(pgid, "SIGTERM");
    for (let i = 0; i < 20 && groupAlive(pgid); i++) await sleep(100);
    if (groupAlive(pgid)) killGroup(pgid, "SIGKILL");
  }
  clearInterval(flushTimer);
  if (killTimer) clearTimeout(killTimer);
  flush();
  await Promise.all([new Promise<void>((r) => eventsOut.end(() => r())), new Promise<void>((r) => stderrOut.end(() => r()))]);
  return { exit, reason: stop ?? "exited", state, stderrTail, startedAt, endedAt: new Date().toISOString() };
}

/** Rebuild parse state from a recorded events.jsonl (crash recovery). */
export function replayEvents(adapter: WorkerAdapter, file: string, state = newParseState()): ParseState {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return state;
  }
  for (const line of text.split("\n")) {
    try {
      adapter.parseLine(line, state);
    } catch {
      /* tolerate */
    }
  }
  return state;
}
