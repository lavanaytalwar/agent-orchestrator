import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface QuotaWindow {
  used_percent: number;
  window_minutes: number;
  resets_at: number | null;
}

export interface QuotaSnapshot {
  primary: QuotaWindow | null;
  secondary: QuotaWindow | null;
  plan_type: string | null;
  rate_limit_reached_type: string | null;
  ts: string | null;
}

export function codexHome(): string {
  return process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
}

function ymd(d: Date): [string, string, string] {
  return [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")];
}

/** Find `~/.codex/sessions/YYYY/MM/DD/rollout-*-<thread_id>.jsonl` around a date (§12.6). */
export function findRolloutFile(threadId: string, home = codexHome(), around = new Date()): string | null {
  const days = [0, -1, 1, -2].map((off) => new Date(around.getTime() + off * 86400e3));
  for (const d of days) {
    const dir = path.join(home, "sessions", ...ymd(d));
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const hit = entries.find((f) => f.startsWith("rollout-") && f.endsWith(`-${threadId}.jsonl`));
    if (hit) return path.join(dir, hit);
  }
  return null;
}

/** Most recent rollout file overall (for the plan-type check in doctor). */
export function latestRolloutFile(home = codexHome()): string | null {
  const root = path.join(home, "sessions");
  const latestDir = (dir: string): string | null => {
    try {
      const names = fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort();
      return names.length ? path.join(dir, names[names.length - 1]!) : null;
    } catch {
      return null;
    }
  };
  const y = latestDir(root);
  const m = y && latestDir(y);
  const d = m && latestDir(m);
  if (!d) return null;
  try {
    const files = fs
      .readdirSync(d)
      .filter((f) => f.startsWith("rollout-") && f.endsWith(".jsonl"))
      .map((f) => ({ f, t: fs.statSync(path.join(d, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    return files.length ? path.join(d, files[0]!.f) : null;
  } catch {
    return null;
  }
}

function toWindow(w: unknown): QuotaWindow | null {
  if (!w || typeof w !== "object") return null;
  const o = w as Record<string, unknown>;
  const used = Number(o.used_percent);
  const win = Number(o.window_minutes);
  if (!Number.isFinite(used) || !Number.isFinite(win)) return null;
  const resets = o.resets_at === null || o.resets_at === undefined ? null : Number(o.resets_at);
  return { used_percent: used, window_minutes: win, resets_at: Number.isFinite(resets) ? resets : null };
}

/** Parse the last `token_count` event carrying `rate_limits` from rollout text. Never throws. */
export function parseQuotaFromRollout(text: string): QuotaSnapshot | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (!l.includes("rate_limits")) continue;
    try {
      const o = JSON.parse(l) as { timestamp?: string; payload?: { type?: string; rate_limits?: Record<string, unknown> } };
      const rl = o.payload?.type === "token_count" ? o.payload.rate_limits : undefined;
      if (!rl) continue;
      return {
        primary: toWindow(rl.primary),
        secondary: toWindow(rl.secondary),
        plan_type: typeof rl.plan_type === "string" ? rl.plan_type : null,
        rate_limit_reached_type: typeof rl.rate_limit_reached_type === "string" ? rl.rate_limit_reached_type : null,
        ts: o.timestamp ?? null,
      };
    } catch {
      continue;
    }
  }
  return null;
}

export function readQuota(file: string): QuotaSnapshot | null {
  try {
    const st = fs.statSync(file);
    const len = Math.min(st.size, 2 * 1024 * 1024);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      return parseQuotaFromRollout(buf.toString("utf8"));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export type Forecast = "ok" | "tight" | "exhausts_before_reset" | "unknown";

/**
 * Forecast a window from readings within its current period: extrapolate the
 * used_percent rate per hour to the reset time (FR-USE-6).
 */
export function forecastWindow(
  readings: { ts: string; used_percent: number }[],
  current: QuotaWindow,
  now = Date.now(),
): { forecast: Forecast; projected_percent: number | null } {
  if (current.used_percent >= 100) return { forecast: "exhausts_before_reset", projected_percent: 100 };
  if (!current.resets_at) return { forecast: current.used_percent > 90 ? "tight" : "unknown", projected_percent: null };
  const resetMs = current.resets_at * 1000;
  const windowStart = resetMs - current.window_minutes * 60e3;
  const inWindow = readings.filter((r) => Date.parse(r.ts) >= windowStart).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  let ratePerHour: number;
  if (inWindow.length >= 2) {
    const a = inWindow[0]!;
    const b = inWindow[inWindow.length - 1]!;
    const hours = (Date.parse(b.ts) - Date.parse(a.ts)) / 3600e3;
    ratePerHour = hours > 0.05 ? Math.max(0, (b.used_percent - a.used_percent) / hours) : 0;
  } else {
    const elapsedH = Math.max(0.25, (now - windowStart) / 3600e3);
    ratePerHour = current.used_percent / elapsedH;
  }
  const hoursLeft = Math.max(0, (resetMs - now) / 3600e3);
  const projected = current.used_percent + ratePerHour * hoursLeft;
  const forecast: Forecast = projected >= 100 ? "exhausts_before_reset" : projected >= 80 ? "tight" : "ok";
  return { forecast, projected_percent: Math.round(projected * 10) / 10 };
}
