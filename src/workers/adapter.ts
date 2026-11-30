import type { ErrorClass, Mode } from "../core/types.js";
import type { WorkerProfile } from "../core/config.js";
import type { ReportResult } from "../workorder/report.js";

export type NormalizedEvent =
  | { kind: "session"; sessionId: string }
  | { kind: "turn_start" }
  | { kind: "message"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "command"; command: string; status: "started" | "ok" | "failed"; exitCode?: number }
  | { kind: "file_change"; paths: string[] }
  | { kind: "tool"; name: string; status: string; detail?: string }
  | { kind: "plan"; items: string[] }
  | { kind: "usage"; input: number; cached: number; output: number; reasoning: number; costUsd?: number }
  | { kind: "error"; message: string; statusCode?: number; name?: string }
  | { kind: "unknown"; raw: string };

export interface Usage {
  /** Total input tokens, including cached ones. */
  input: number;
  cached: number;
  output: number;
  reasoning: number;
  costUsd: number;
  /** True when the harness reported a cost (OpenCode `part.cost`). */
  costReported: boolean;
}

export interface ParseState {
  sessionId?: string;
  messages: string[];
  /** OpenCode: text parts grouped by step. */
  steps: string[][];
  commandsInFlight: Set<string>;
  errors: { message: string; statusCode?: number; name?: string }[];
  warnings: string[];
  usage: Usage;
  denials: { tool: string; detail: string }[];
  fileChanges: Set<string>;
  turnCompleted: boolean;
  turnFailed: boolean;
  eventCount: number;
}

export function newParseState(): ParseState {
  return {
    messages: [],
    steps: [],
    commandsInFlight: new Set(),
    errors: [],
    warnings: [],
    usage: { input: 0, cached: 0, output: 0, reasoning: 0, costUsd: 0, costReported: false },
    denials: [],
    fileChanges: new Set(),
    turnCompleted: false,
    turnFailed: false,
    eventCount: 0,
  };
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
}

export interface Invocation {
  bin: string;
  argv: string[];
  env: Record<string, string>;
  /** Fed to the worker's stdin (Codex reads the prompt from stdin). */
  stdinFile?: string;
  cwd: string;
}

export interface HealthCheck {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
  warn?: boolean;
}

export interface Health {
  ok: boolean;
  binary?: string;
  version?: string;
  checks: HealthCheck[];
  warnings: string[];
  checked_at: string;
  /** Extra facts, e.g. Codex plan type or OpenCode paths. */
  facts?: Record<string, unknown>;
}

export interface RoundContext {
  jobId: string;
  round: number;
  mode: Mode;
  profile: WorkerProfile;
  bin: string;
  worktree: string;
  jobDir: string;
  roundDir: string;
  promptFile: string;
  promptText: string;
  /** Resume this harness session when set (FR-EXE-6). */
  sessionId?: string | null;
  images: string[];
  network: boolean;
  model: string;
  effort?: string | null;
  variant?: string | null;
  baseEnv: Record<string, string>;
  /** Where the final report file is written (Codex `-o`). */
  finalFile: string;
  opencodePaths?: { data: string; tmp: string };
  instructions?: string[];
}

export interface ClassifiedError {
  errorClass: ErrorClass;
  message: string;
  /** Parsed reset time (ISO), when the error says when the limit resets. */
  resetAt?: string;
  /** Fixed cooldown length, e.g. 2 min for a full Ollama request queue. */
  cooldownMin?: number;
  /** Cooldown target: the worker itself (Codex) or its provider pool (Ollama). */
  scope: "worker" | "pool";
}

export interface PreflightOptions {
  env: Record<string, string>;
  /** Skip the slower network/model checks. */
  quick?: boolean;
}

export interface WorkerAdapter {
  readonly harness: "codex" | "opencode";
  preflight(profile: WorkerProfile, bin: string | null, opts: PreflightOptions): Promise<Health>;
  buildInvocation(ctx: RoundContext): Invocation;
  parseLine(line: string, state: ParseState): NormalizedEvent[];
  extractReport(state: ParseState, finalFile: string): ReportResult;
  buildRepairInvocation?(ctx: RoundContext, errors: string[]): Invocation;
  classifyError(state: ParseState, exit: ExitInfo, stderrTail: string, patterns?: Record<string, string>): ClassifiedError | null;
}

/** One-line summary of a normalized event for the events table and tails. */
export function summarizeEvent(e: NormalizedEvent): string {
  const clip = (s: string, n = 240) => (s.length > n ? s.slice(0, n) + "…" : s).replace(/\s+/g, " ").trim();
  switch (e.kind) {
    case "session":
      return `session ${e.sessionId}`;
    case "turn_start":
      return "turn started";
    case "message":
      return `message: ${clip(e.text)}`;
    case "reasoning":
      return `reasoning (${e.text.length} chars)`;
    case "command":
      return `command ${e.status}${e.exitCode !== undefined ? ` (exit ${e.exitCode})` : ""}: ${clip(e.command, 300)}`;
    case "file_change":
      return `file_change: ${clip(e.paths.join(", "))}`;
    case "tool":
      return `tool ${e.name} ${e.status}${e.detail ? `: ${clip(e.detail)}` : ""}`;
    case "plan":
      return `plan: ${clip(e.items.join(" | "))}`;
    case "usage":
      return `usage: in=${e.input} cached=${e.cached} out=${e.output} reasoning=${e.reasoning}${e.costUsd !== undefined ? ` cost=$${e.costUsd.toFixed(5)}` : ""}`;
    case "error":
      return `error${e.statusCode ? ` ${e.statusCode}` : ""}: ${clip(e.message)}`;
    case "unknown":
      return `unknown: ${clip(e.raw, 160)}`;
  }
}

/** Parse "try again in 3 hours", "try again in 45m", ISO timestamps or epoch seconds into an ISO reset time. */
export function parseResetTime(text: string, now = Date.now()): string | undefined {
  const tryIn = /try again in\s+([^.\n;]+)/i.exec(text);
  if (tryIn) {
    let ms = 0;
    const re = /(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(tryIn[1]!))) {
      const n = Number(m[1]);
      const u = m[2]!.toLowerCase();
      if (u.startsWith("s")) ms += n * 1e3;
      else if (u.startsWith("mi") || u === "m") ms += n * 60e3;
      else if (u.startsWith("h")) ms += n * 3600e3;
      else if (u.startsWith("d")) ms += n * 86400e3;
    }
    if (ms > 0) return new Date(now + ms).toISOString();
  }
  const iso = /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/.exec(text);
  if (iso) {
    const t = Date.parse(iso[1]!.replace(" ", "T"));
    if (!Number.isNaN(t) && t > now) return new Date(t).toISOString();
  }
  const epoch = /resets?_?at["':\s]+(\d{10})\b/i.exec(text);
  if (epoch) {
    const t = Number(epoch[1]) * 1000;
    if (t > now) return new Date(t).toISOString();
  }
  return undefined;
}

export function compilePattern(src: string | undefined, fallback: RegExp): RegExp {
  if (!src) return fallback;
  try {
    return new RegExp(src, "i");
  } catch {
    return fallback;
  }
}
