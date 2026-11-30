// Shared helpers for the fake worker binaries. Erasable TypeScript only (run via Node type stripping).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

export interface Edit {
  path: string;
  content?: string;
  append?: string;
  delete?: boolean;
  /** Generate this many synthetic lines (keeps big files out of the work order). */
  lines?: number;
}

export interface Spec {
  scenario?: string;
  edits?: Edit[];
  revision_edits?: Edit[];
  status?: string;
  summary?: string;
  claims?: { files_changed?: unknown[]; commands?: { command: string; exit_code: number | null; result: string }[] };
  sleep_s?: number;
  exit_code?: number;
  error_message?: string;
  spawn_child?: boolean;
  try_commands?: string[];
}

export interface Session {
  id: string;
  acIds: string[];
  commands: string[];
  steps: number;
  turns: number;
  spec: Spec;
}

export function sessionDir(): string {
  const d = path.join(process.env.TMPDIR ?? os.tmpdir(), "orch-fake-sessions");
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function loadSession(id: string): Session | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(sessionDir(), `${id}.json`), "utf8")) as Session;
  } catch {
    return null;
  }
}

export function saveSession(s: Session): void {
  fs.writeFileSync(path.join(sessionDir(), `${s.id}.json`), JSON.stringify(s));
}

/** The ```fake-worker {json}``` directive embedded in a work order or revision order. */
export function parseSpec(prompt: string): Spec | null {
  const m = /```fake-worker\s*\n([\s\S]*?)\n```/.exec(prompt);
  if (!m) return null;
  return JSON.parse(m[1]!) as Spec;
}

export function acceptanceIds(prompt: string): string[] {
  return [...new Set([...prompt.matchAll(/^\s*-\s*(AC\d+)\s*:/gm)].map((m) => m[1]!))];
}

export function planSteps(prompt: string): number {
  const sec = /## Plan\n([\s\S]*?)(?:\n## |\n---)/.exec(prompt);
  return sec ? [...sec[1]!.matchAll(/^\d+\.\s/gm)].length : 1;
}

export function verificationCommands(prompt: string): string[] {
  const sec = /## Verification commands\n```[a-z]*\n([\s\S]*?)\n```/.exec(prompt);
  if (!sec) return [];
  return sec[1]!.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
}

/** Apply edits inside the worktree; returns report-style file entries. */
export function applyEdits(wt: string, edits: Edit[]): { path: string; change: string; purpose: string }[] {
  const out: { path: string; change: string; purpose: string }[] = [];
  for (const e of edits) {
    const p = path.join(wt, e.path);
    const existed = fs.existsSync(p);
    if (e.delete) {
      fs.rmSync(p, { force: true });
      out.push({ path: e.path, change: "deleted", purpose: "work order" });
      continue;
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (e.append !== undefined) fs.appendFileSync(p, e.append);
    else if (e.lines) fs.writeFileSync(p, Array.from({ length: e.lines }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n") + "\n");
    else fs.writeFileSync(p, e.content ?? "");
    out.push({ path: e.path, change: existed ? "modified" : "added", purpose: "work order" });
  }
  return out;
}

export function buildReport(s: Session, files: { path: string; change: string; purpose: string }[]): Record<string, unknown> {
  const spec = s.spec;
  return {
    status: spec.status ?? "completed",
    summary: spec.summary ?? "Fake worker completed the work order.",
    steps: Array.from({ length: Math.max(1, s.steps) }, (_, i) => ({ step: i + 1, status: "done", notes: "done" })),
    files_changed: spec.claims?.files_changed ?? files,
    commands_run: spec.claims?.commands ?? s.commands.map((c) => ({ command: c, exit_code: 0, result: "passed" })),
    acceptance: s.acIds.map((id) => ({ id, met: true, evidence: "verified by the fake worker" })),
    deviations: [],
    assumptions: [],
    open_questions: [],
  };
}

export function newId(prefix: string): string {
  return prefix + crypto.randomBytes(8).toString("hex");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** A grandchild in the worker's process group, to prove group termination leaves no orphans. */
export function spawnGrandchild(): void {
  const child = spawn("/bin/sh", ["-c", "sleep 600"], { stdio: "ignore" });
  child.unref();
  fs.writeFileSync(path.join(sessionDir(), `grandchild-${process.pid}.pid`), String(child.pid));
}

/** Marker so "crash_once" crashes only on the first attempt for a worktree. */
export function firstTime(key: string): boolean {
  const f = path.join(sessionDir(), `once-${crypto.createHash("sha1").update(key).digest("hex")}`);
  if (fs.existsSync(f)) return false;
  fs.writeFileSync(f, "1");
  return true;
}
